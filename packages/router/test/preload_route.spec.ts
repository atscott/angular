/**
 * @license
 * Copyright Google LLC All Rights Reserved.
 *
 * Use of this source code is governed by an MIT-style license that can be
 * found in the LICENSE file at https://angular.dev/license
 */

import {Component, DestroyRef, inject, InjectionToken, resource} from '@angular/core';
import {TestBed} from '@angular/core/testing';
import {Observable} from 'rxjs';
import {
  ActivatedRoute,
  ActivatedRouteSnapshot,
  DetachedRouteHandle,
  Event,
  nonBlocking,
  provideRouter,
  RedirectCommand,
  Route,
  Router,
  RouteReuseStrategy,
  RouterConfigOptions,
  RouterFeatures,
  RouterOutlet,
  UrlHandlingStrategy,
  withAutoCleanupInjectors,
  withRouterConfig,
  withRouterResources,
} from '@angular/router';

import {timeout, useAutoTick} from '../../private/testing/src/utils';
import {injectPreloadRoute} from '../src/preload_route';
import {RouterTestingHarness} from '../testing';

@Component({template: 'home'})
class Home {}

@Component({template: 'a'})
class ComponentA {}

@Component({template: 'b'})
class ComponentB {}

@Component({
  imports: [RouterOutlet],
  template: `<span class="org">{{ route.resources?.['org']?.value() }}</span
    ><router-outlet />`,
})
class OrgShell {
  readonly route = inject(ActivatedRoute);
}

/**
 * An `org/:orgId` route with a resolver and a resource, and a `settings` child whose resource
 * reads both. Every run and every destroyed resource injector is appended to `log`.
 */
function orgRoutes(log: string[]): Route[] {
  return [
    {
      path: 'org/:orgId',
      component: OrgShell,
      resolve: {
        orgTitle: (route: ActivatedRouteSnapshot) => {
          log.push(`resolve:${route.params['orgId']}`);
          return `title-${route.params['orgId']}`;
        },
      },
      resources: (ctx) => {
        const orgId = ctx.params()['orgId'];
        log.push(`resources:${orgId}`);
        inject(DestroyRef).onDestroy(() => log.push(`destroy:${orgId}`));
        return {
          org: resource({
            params: () => ctx.params()['orgId'],
            loader: async ({params}) => `org-${params}`,
          }),
        };
      },
      children: [
        {path: 'dashboard', component: ComponentA},
        {
          path: 'settings',
          component: ComponentB,
          resources: (ctx) => ({
            settings: resource({
              params: ({chain}) => `${chain(ctx.resources()['org'])}:${ctx.data()['orgTitle']}`,
              loader: async ({params}) => {
                log.push(`settings:${params}`);
                return params;
              },
            }),
          }),
        },
      ],
    },
  ];
}

describe('injectPreloadRoute', () => {
  useAutoTick();

  async function setup(
    routes: Route[],
    config: RouterConfigOptions = {},
    features: RouterFeatures[] = [],
  ) {
    TestBed.configureTestingModule({
      providers: [
        provideRouter(routes, withRouterResources(), withRouterConfig(config), ...features),
      ],
    });
    const harness = await RouterTestingHarness.create();
    const router = TestBed.inject(Router);
    const preload = TestBed.runInInjectionContext(() => injectPreloadRoute());
    return {harness, router, preload};
  }

  describe('code', () => {
    it('loads the lazy code of every matched route and leaves data alone', async () => {
      const calls: string[] = [];
      const {router, preload} = await setup([
        {
          path: 'lazy',
          loadChildren: async () => {
            calls.push('children');
            return [
              {
                path: 'detail',
                loadComponent: async () => {
                  await timeout(1);
                  calls.push('component');
                  return ComponentA;
                },
                loadConfig: async () => {
                  calls.push('config');
                  return {resolve: {item: () => calls.push('resolver')}};
                },
              },
            ];
          },
        },
      ]);

      await preload(router.parseUrl('/lazy/detail'));
      expect(calls.sort()).toEqual(['children', 'component', 'config']);

      await router.navigateByUrl('/lazy/detail');
      expect(calls.sort()).toEqual(['children', 'component', 'config', 'resolver']);
    });

    it('loads components while the route configs are still loading', async () => {
      const config = Promise.withResolvers<{}>();
      let componentStarted = false;
      const {preload} = await setup([
        {
          path: 'feature',
          loadConfig: () => config.promise,
          loadComponent: async () => {
            componentStarted = true;
            return ComponentA;
          },
        },
      ]);

      const done = preload('/feature');
      await timeout();
      expect(componentStarted).toBeTrue();

      config.resolve({});
      await done;
    });

    it('loads a parent component while its children load with the onMatch strategy', async () => {
      const children = Promise.withResolvers<Route[]>();
      let componentStarted = false;
      const {preload} = await setup(
        [
          {
            path: 'parent',
            loadComponent: async () => {
              componentStarted = true;
              return ComponentA;
            },
            loadChildren: () => children.promise,
          },
        ],
        {componentLoadStrategy: 'onMatch'},
      );

      const done = preload('/parent/child');
      await timeout();
      expect(componentStarted).toBeTrue();

      children.resolve([{path: 'child', component: ComponentB}]);
      await done;
    });

    it('does not load components when includeComponents is false', async () => {
      const calls: string[] = [];
      const {preload} = await setup(
        [
          {
            path: 'lazy',
            loadComponent: async () => {
              calls.push('component');
              return ComponentA;
            },
            loadChildren: async () => {
              calls.push('children');
              return [
                {
                  path: 'detail',
                  component: ComponentB,
                  loadConfig: async () => {
                    calls.push('config');
                    return {resolve: {item: () => calls.push('resolver')}};
                  },
                },
              ];
            },
          },
        ],
        {componentLoadStrategy: 'onMatch'},
      );

      await preload('/lazy/detail', {includeComponents: false, includeData: true});

      expect(calls).toEqual(['children', 'config', 'resolver']);
    });
  });

  describe('canMatch', () => {
    it('runs the guards, skips non-matching siblings and follows redirects', async () => {
      const loaded: string[] = [];
      const {preload} = await setup([
        {
          path: 'feature',
          canMatch: [() => false],
          loadComponent: async () => {
            loaded.push('blocked');
            return ComponentA;
          },
        },
        {
          path: 'feature',
          canMatch: [() => new RedirectCommand(inject(Router).parseUrl('/other'))],
          loadComponent: async () => {
            loaded.push('redirected');
            return ComponentA;
          },
        },
        {
          path: 'other',
          loadComponent: async () => {
            loaded.push('other');
            return ComponentB;
          },
        },
      ]);

      await preload('/feature');

      expect(loaded).toEqual(['other']);
    });
  });

  describe('data', () => {
    it('runs resolvers in the route injector without running canActivate', async () => {
      const TOKEN = new InjectionToken<string>('TOKEN');
      const calls: string[] = [];
      const {preload} = await setup([
        {
          path: 'guarded',
          component: ComponentA,
          providers: [{provide: TOKEN, useValue: 'route-provider'}],
          canActivate: [() => calls.push('canActivate') < 0],
          resolve: {item: () => calls.push(inject(TOKEN))},
        },
      ]);

      await preload('/guarded', {includeData: true});

      expect(calls).toEqual(['route-provider']);
    });

    it('runs resolvers when withRouterResources is not enabled', async () => {
      const calls: string[] = [];
      TestBed.configureTestingModule({
        providers: [
          provideRouter([
            {
              path: 'resolvers-only',
              loadComponent: async () => {
                calls.push('component');
                return ComponentA;
              },
              resolve: {
                item: () => {
                  calls.push('resolver');
                  return 'value';
                },
              },
            },
          ]),
        ],
      });
      await RouterTestingHarness.create();
      const preload = TestBed.runInInjectionContext(() => injectPreloadRoute());

      await preload('/resolvers-only', {includeData: true});

      expect(calls.sort()).toEqual(['component', 'resolver']);
    });

    it('runs resources while resolvers run and holds back the ones that read ctx.data()', async () => {
      const resolver = Promise.withResolvers<string>();
      const independentLoaded = Promise.withResolvers<void>();
      const loaded: string[] = [];
      const {preload} = await setup([
        {
          path: 'item/:id',
          component: ComponentA,
          resolve: {fromResolver: () => resolver.promise},
          resources: (ctx) => ({
            independent: resource({
              params: () => ctx.params()['id'],
              loader: async ({params}) => {
                loaded.push(`independent:${params}`);
                independentLoaded.resolve();
              },
            }),
            dependent: resource({
              params: () => ctx.data()['fromResolver'],
              loader: async ({params}) => {
                loaded.push(`dependent:${params}`);
              },
            }),
          }),
        },
      ]);

      const done = preload('/item/7', {includeData: true});
      await independentLoaded.promise;
      expect(loaded).toEqual(['independent:7']);

      resolver.resolve('resolved');
      await done;
      expect(loaded).toEqual(['independent:7', 'dependent:resolved']);
    });

    it('stops when a resolver completes without a value', async () => {
      const warn = spyOn(console, 'warn');
      const events: string[] = [];
      const {preload} = await setup([
        {
          path: 'empty',
          component: ComponentA,
          resolve: {
            nothing: () => new Observable<never>((s) => queueMicrotask(() => s.complete())),
          },
          resources: (ctx) => {
            inject(DestroyRef).onDestroy(() => events.push('destroyed'));
            return {
              waiting: resource({
                params: () => ctx.data(),
                loader: async () => {
                  events.push('loaded');
                },
              }),
            };
          },
        },
      ]);

      await preload('/empty', {includeData: true});

      expect(events).toEqual(['destroyed']);
      expect(warn).not.toHaveBeenCalled();
    });

    it('follows a RedirectCommand from a resolver and stops the route it came from', async () => {
      const oldLoaderStarted = Promise.withResolvers<void>();
      const events: string[] = [];
      const {preload} = await setup([
        {
          path: 'old',
          component: ComponentA,
          resolve: {
            redirect: async () => {
              const router = inject(Router);
              await oldLoaderStarted.promise;
              return new RedirectCommand(router.parseUrl('/new'));
            },
          },
          resources: () => ({
            slow: resource({
              loader: async ({abortSignal}) => {
                abortSignal.addEventListener('abort', () => events.push('old aborted'));
                oldLoaderStarted.resolve();
                await timeout(100);
              },
            }),
          }),
        },
        {
          path: 'new',
          component: ComponentB,
          resources: () => ({
            item: resource({
              loader: async () => {
                events.push('new loaded');
              },
            }),
          }),
        },
      ]);

      await preload('/old', {includeData: true});

      expect(events).toEqual(['old aborted', 'new loaded']);
    });

    it('follows a RedirectCommand thrown by a blocking resource', async () => {
      const warn = spyOn(console, 'warn');
      const events: string[] = [];
      const {preload} = await setup([
        {
          path: 'old',
          component: ComponentA,
          resources: () => {
            const router = inject(Router);
            return {
              redirect: resource({
                loader: async () => {
                  throw new RedirectCommand(router.parseUrl('/new'));
                },
              }),
            };
          },
        },
        {
          path: 'new',
          component: ComponentB,
          resources: () => ({
            item: resource({
              loader: async () => {
                events.push('new loaded');
              },
            }),
          }),
        },
      ]);

      await preload('/old', {includeData: true});

      expect(events).toEqual(['new loaded']);
      expect(warn).not.toHaveBeenCalled();
    });

    it('waits for non-blocking resources and ignores their errors', async () => {
      const events: string[] = [];
      const {preload} = await setup([
        {
          path: 'non-blocking',
          component: ComponentA,
          resources: () => {
            inject(DestroyRef).onDestroy(() => events.push('destroyed'));
            return {
              slow: nonBlocking(
                resource({
                  loader: async () => {
                    await timeout(10);
                    events.push('loaded');
                  },
                }),
              ),
              failing: nonBlocking(
                resource({
                  loader: async () => {
                    throw new Error('non-blocking failure');
                  },
                }),
              ),
            };
          },
        },
      ]);

      await preload('/non-blocking', {includeData: true});

      expect(events).toEqual(['loaded', 'destroyed']);
    });

    it('warns about a URL it cannot preload and never rejects', async () => {
      const warn = spyOn(console, 'warn');
      const {preload} = await setup([
        {
          path: 'failing-resolver',
          component: ComponentA,
          resolve: {item: () => Promise.reject(new Error('resolver failure'))},
        },
        {
          path: 'failing-resource',
          component: ComponentA,
          resources: () => ({
            item: resource({
              loader: async () => {
                throw new Error('resource failure');
              },
            }),
          }),
        },
        {
          path: 'loop',
          component: ComponentA,
          resolve: {item: () => new RedirectCommand(inject(Router).parseUrl('/loop'))},
        },
      ]);

      await expectAsync(preload('/no-match')).toBeResolved();
      await expectAsync(preload('/failing-resolver', {includeData: true})).toBeResolved();
      await expectAsync(preload('/failing-resource', {includeData: true})).toBeResolved();
      await expectAsync(preload('/loop', {includeData: true})).toBeResolved();

      expect(warn).toHaveBeenCalledTimes(4);
    });

    it('stops resolvers and destroys resources when aborted', async () => {
      const loaderStarted = Promise.withResolvers<void>();
      const events: string[] = [];
      const controller = new AbortController();
      const {preload} = await setup([
        {
          path: 'abortable',
          component: ComponentA,
          resolve: {
            item: () => new Observable(() => () => events.push('resolver unsubscribed')),
          },
          resources: () => {
            inject(DestroyRef).onDestroy(() => events.push('destroyed'));
            return {
              item: resource({
                loader: async () => {
                  loaderStarted.resolve();
                  await timeout(100);
                },
              }),
            };
          },
        },
      ]);

      const done = preload('/abortable', {includeData: true, signal: controller.signal});
      await loaderStarted.promise;
      controller.abort();
      await done;

      expect(events).toEqual(['resolver unsubscribed', 'destroyed']);
    });

    it('stops cleanly when the injector is destroyed mid-preload or beforehand', async () => {
      const loaderStarted = Promise.withResolvers<void>();
      const events: string[] = [];
      const warn = spyOn(console, 'warn');
      const {preload} = await setup([
        {
          path: 'pending',
          component: ComponentA,
          resolve: {
            item: () => new Observable(() => () => events.push('resolver unsubscribed')),
          },
          resources: () => {
            inject(DestroyRef).onDestroy(() => events.push('destroyed'));
            return {
              item: resource({
                loader: async () => {
                  loaderStarted.resolve();
                  await timeout(100);
                },
              }),
            };
          },
        },
      ]);

      const done = preload('/pending', {includeData: true});
      await loaderStarted.promise;
      TestBed.resetTestingModule();
      await expectAsync(done).toBeResolved();
      expect(events).toEqual(['resolver unsubscribed', 'destroyed']);

      // Calling after destruction resolves silently without throwing or warning.
      await expectAsync(preload('/pending', {includeData: true})).toBeResolved();
      expect(warn).not.toHaveBeenCalled();
    });
  });

  describe('UrlHandlingStrategy', () => {
    it('applies merge, shouldProcessUrl and extract', async () => {
      const warn = spyOn(console, 'warn');
      const seenParams: Array<Record<string, string>> = [];
      const strategy: UrlHandlingStrategy = {
        shouldProcessUrl: (url) => !url.toString().startsWith('/external'),
        extract: (url) => {
          const copy = TestBed.inject(Router).parseUrl(url.toString());
          delete copy.queryParams['unmanaged'];
          return copy;
        },
        merge: (newUrlPart, rawUrl) => {
          const copy = TestBed.inject(Router).parseUrl(newUrlPart.toString());
          if (rawUrl.queryParams['org'] && !copy.queryParams['org']) {
            copy.queryParams['org'] = rawUrl.queryParams['org'];
          }
          return copy;
        },
      };
      TestBed.configureTestingModule({
        providers: [
          provideRouter(
            [
              {path: '', component: Home},
              {
                path: 'item',
                component: ComponentA,
                resolve: {
                  qp: (route: ActivatedRouteSnapshot) => {
                    seenParams.push({...route.queryParams});
                    return true;
                  },
                },
              },
              {
                path: 'to-external',
                canMatch: [() => new RedirectCommand(inject(Router).parseUrl('/external/page'))],
                component: ComponentB,
              },
            ],
            withRouterResources(),
          ),
          {provide: UrlHandlingStrategy, useValue: strategy},
        ],
      });
      const harness = await RouterTestingHarness.create();
      await harness.navigateByUrl('/?org=acme');
      const preload = TestBed.runInInjectionContext(() => injectPreloadRoute());

      // Preserves `org` via `merge` and drops `unmanaged` via `extract`.
      await preload('/item?unmanaged=1', {includeData: true});
      expect(seenParams).toEqual([{org: 'acme'}]);

      // Skips unmanaged URLs silently (both directly and after a redirect).
      await preload('/external/page', {includeData: true});
      await preload('/to-external', {includeData: true});
      expect(warn).not.toHaveBeenCalled();
    });
  });

  describe('with active routes', () => {
    it('reruns the resources of an active route in a separate injector and reuses its resolved data', async () => {
      const log: string[] = [];
      const {harness, preload} = await setup(orgRoutes(log), {
        paramsInheritanceStrategy: 'always',
      });
      await harness.navigateByUrl('/org/acme/dashboard');
      log.length = 0;

      await preload('/org/acme/settings', {includeData: true});

      expect(log).toEqual(['resources:acme', 'settings:org-acme:title-acme', 'destroy:acme']);
      expect(harness.routeNativeElement?.querySelector('.org')?.textContent).toBe('org-acme');
    });

    it('preloads other params of an active route without changing it', async () => {
      const log: string[] = [];
      const {harness, preload} = await setup(orgRoutes(log), {
        paramsInheritanceStrategy: 'always',
      });
      await harness.navigateByUrl('/org/acme/dashboard');
      log.length = 0;

      await preload('/org/beta/settings', {includeData: true});

      expect(log).toEqual([
        'resolve:beta',
        'resources:beta',
        'settings:org-beta:title-beta',
        'destroy:beta',
      ]);
      expect(harness.routeNativeElement?.querySelector('.org')?.textContent).toBe('org-acme');

      // The active route still has its own params, data and resources.
      log.length = 0;
      await harness.navigateByUrl('/org/acme/settings');
      expect(log).toEqual(['settings:org-acme:title-acme']);
    });

    it('leaves a navigation to the URL being preloaded alone', async () => {
      const loader = Promise.withResolvers<string>();
      const events: string[] = [];
      const {harness, router, preload} = await setup([
        {path: '', component: Home},
        {
          path: 'org/:orgId',
          component: OrgShell,
          resources: () => {
            inject(DestroyRef).onDestroy(() => events.push('destroyed'));
            return {org: resource({loader: () => loader.promise})};
          },
        },
      ]);

      const preloaded = preload('/org/acme', {includeData: true});
      const navigated = router.navigateByUrl('/org/acme');
      loader.resolve('org-acme');
      await Promise.all([preloaded, navigated]);
      await harness.fixture.whenStable();

      expect(events).toEqual(['destroyed']);
      expect(harness.routeNativeElement?.querySelector('.org')?.textContent).toBe('org-acme');
    });

    it('keeps route injectors for concurrent preloads across NavigationEnd and runs deferred cleanup after they settle', async () => {
      const TOKEN = new InjectionToken<string>('TOKEN');
      const preload1 = Promise.withResolvers<string>();
      const preload1Started = Promise.withResolvers<void>();
      const preload2 = Promise.withResolvers<string>();
      const preload2Started = Promise.withResolvers<void>();
      const events: string[] = [];
      const warn = spyOn(console, 'warn');
      const {router, preload} = await setup(
        [
          {path: '', component: Home},
          {
            path: 'leaving',
            component: ComponentA,
            providers: [
              {
                provide: TOKEN,
                useFactory: () => {
                  inject(DestroyRef).onDestroy(() => events.push('leaving-destroyed'));
                  return 'leaving';
                },
              },
            ],
            resolve: {init: () => inject(TOKEN)},
          },
          {path: 'other', component: ComponentA},
          {
            path: 'provided-a',
            component: ComponentA,
            providers: [{provide: TOKEN, useValue: 'provider-a'}],
            resolve: {
              parent: () => {
                preload1Started.resolve();
                return preload1.promise;
              },
            },
            children: [
              {
                path: 'child',
                component: ComponentB,
                resolve: {child: () => events.push(inject(TOKEN))},
              },
            ],
          },
          {
            path: 'provided-b',
            component: ComponentA,
            providers: [{provide: TOKEN, useValue: 'provider-b'}],
            resolve: {
              parent: () => {
                preload2Started.resolve();
                return preload2.promise;
              },
            },
            children: [
              {
                path: 'child',
                component: ComponentB,
                resolve: {child: () => events.push(inject(TOKEN))},
              },
            ],
          },
        ],
        {},
        [withAutoCleanupInjectors()],
      );

      await router.navigateByUrl('/leaving');

      const done1 = preload('/provided-a/child', {includeData: true});
      const done2 = preload('/provided-b/child', {includeData: true});
      await Promise.all([preload1Started.promise, preload2Started.promise]);

      // Navigating away triggers NavigationEnd while both preloads are in flight.
      await router.navigateByUrl('/other');
      expect(events).toEqual([]);

      preload1.resolve('v1');
      await done1;
      // Still one preload in flight, so deferred cleanup has not run yet.
      expect(events).toEqual(['provider-a']);

      preload2.resolve('v2');
      await done2;
      // Both preloads settled; deferred cleanup destroys the unused `/leaving` injector.
      expect(events).toEqual(['provider-a', 'provider-b', 'leaving-destroyed']);
      expect(warn).not.toHaveBeenCalled();
    });

    it('does not retrieve or reload routes stored by the RouteReuseStrategy', async () => {
      @Component({
        template: `{{ route.resources?.['item']?.value() }}`,
      })
      class StoredItem {
        readonly route = inject(ActivatedRoute);
      }

      const stored = new Map<string, DetachedRouteHandle>();
      const strategy: RouteReuseStrategy = {
        shouldDetach: (route) => route.routeConfig?.path === 'stored/:id',
        store: (route, handle) => {
          if (handle) stored.set(route.routeConfig!.path!, handle);
        },
        shouldAttach: (route) => stored.has(route.routeConfig?.path ?? ''),
        retrieve: (route) => stored.get(route.routeConfig?.path ?? '') ?? null,
        shouldReuseRoute: (future, curr) => future.routeConfig === curr.routeConfig,
      };
      const loadedIds: string[] = [];
      TestBed.configureTestingModule({
        providers: [
          provideRouter(
            [
              {path: '', component: Home},
              {
                path: 'stored/:id',
                component: StoredItem,
                resources: (ctx) => ({
                  item: resource({
                    params: () => ctx.params()['id'],
                    loader: async ({params}) => {
                      loadedIds.push(params);
                      return `item-${params}`;
                    },
                  }),
                }),
              },
            ],
            withRouterResources(),
          ),
          {provide: RouteReuseStrategy, useValue: strategy},
        ],
      });
      const harness = await RouterTestingHarness.create();
      await harness.navigateByUrl('/stored/first');
      await harness.navigateByUrl('/');
      loadedIds.length = 0;

      // Preloading with different params runs in a fresh transient route, not the stored handle.
      await TestBed.runInInjectionContext(() => injectPreloadRoute())('/stored/other', {
        includeData: true,
      });
      expect(loadedIds).toEqual(['other']);

      // Reattaching the stored route for `first` still has its untouched resource and value.
      loadedIds.length = 0;
      await harness.navigateByUrl('/stored/first');
      expect(loadedIds).toEqual([]);
      expect(harness.routeNativeElement?.textContent).toBe('item-first');
    });

    it('does not emit navigation events or disturb a navigation in flight', async () => {
      const resolver = Promise.withResolvers<string>();
      const {router, preload} = await setup([
        {path: '', component: Home},
        {path: 'slow', component: ComponentA, resolve: {item: () => resolver.promise}},
        {path: 'preloaded', component: ComponentB, resolve: {item: () => 'value'}},
      ]);
      const navigated = router.navigateByUrl('/slow');
      await timeout();
      const events: Event[] = [];
      router.events.subscribe((e) => events.push(e));

      await preload('/preloaded', {includeData: true});

      expect(events).toEqual([]);
      resolver.resolve('value');
      await expectAsync(navigated).toBeResolvedTo(true);
      expect(router.url).toBe('/slow');
    });
  });
});
