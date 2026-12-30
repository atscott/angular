/**
 * @license
 * Copyright Google LLC All Rights Reserved.
 *
 * Use of this source code is governed by an MIT-style license that can be
 * found in the LICENSE file at https://angular.dev/license
 */

import {
  Component,
  DestroyRef,
  EnvironmentInjector,
  inject,
  InjectionToken,
  provideEnvironmentInitializer,
  resource,
  runInInjectionContext,
} from '@angular/core';
import {TestBed} from '@angular/core/testing';
import {EMPTY, Observable} from 'rxjs';
import {
  ActivatedRoute,
  ActivatedRouteSnapshot,
  DetachedRouteHandle,
  Event,
  injectPreloadRoute,
  NavigationEnd,
  NavigationStart,
  nonBlocking,
  PreloadRouteOptions,
  provideRouter,
  RedirectCommand,
  Route,
  Router,
  RouteReuseStrategy,
  RouterOutlet,
  withRouterConfig,
  withRouterResources,
} from '@angular/router';
import {RouterTestingHarness} from '../testing';
import {timeout, useAutoTick} from '../../private/testing/src/utils';

@Component({template: '<div>Initial</div>'})
class RootCmp {}

@Component({template: '<div>A</div>'})
class ComponentA {}

@Component({template: '<div>B</div>'})
class ComponentB {}

@Component({
  imports: [RouterOutlet],
  template: `<div class="org">{{ route.resources?.['org']?.value() }}</div>
    <router-outlet />`,
})
class OrgShellCmp {
  readonly route = inject(ActivatedRoute);
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return {promise, resolve, reject};
}

describe('injectPreloadRoute', () => {
  useAutoTick();

  async function setup(
    routes: Route[],
    options?: {
      withResources?: boolean;
      componentLoadStrategy?: 'deferred' | 'onRecognize' | 'onMatch';
    },
  ) {
    const features = [
      ...(options?.withResources === false ? [] : [withRouterResources()]),
      ...(options?.componentLoadStrategy
        ? [withRouterConfig({componentLoadStrategy: options.componentLoadStrategy})]
        : []),
    ];
    TestBed.configureTestingModule({
      providers: [provideRouter(routes, ...features)],
    });
    const harness = await RouterTestingHarness.create();
    const router = TestBed.inject(Router);
    const injector = TestBed.inject(EnvironmentInjector);
    const preloadRoute = runInInjectionContext(injector, () => injectPreloadRoute());
    const preload = (
      url: string | ReturnType<Router['parseUrl']>,
      preloadOptions?: PreloadRouteOptions,
    ) => preloadRoute(url, preloadOptions);
    return {harness, router, preload, preloadRoute, injector};
  }

  describe('code preloading (default)', () => {
    it('preloads loadComponent and accepts string URLs and UrlTrees outside an injection context', async () => {
      let loadACount = 0;
      let loadBCount = 0;
      const routes: Route[] = [
        {
          path: 'a',
          loadComponent: () => {
            loadACount++;
            return Promise.resolve(ComponentA);
          },
        },
        {
          path: 'b',
          loadComponent: () => {
            loadBCount++;
            return Promise.resolve(ComponentB);
          },
        },
      ];
      const {router, preloadRoute} = await setup(routes);

      await preloadRoute('/a');
      await preloadRoute(router.parseUrl('/b'));

      expect(loadACount).toBe(1);
      expect(loadBCount).toBe(1);

      // Navigating afterwards reuses the cached component without invoking loadComponent again.
      await router.navigateByUrl('/a');
      expect(loadACount).toBe(1);
    });

    it('throws when injectPreloadRoute is called outside an injection context', async () => {
      await setup([{path: 'a', component: ComponentA}]);

      expect(() => injectPreloadRoute()).toThrowError(/inject\(\)/);
    });

    it('preloads loadChildren and skips deprecated canLoad guards', async () => {
      let loadChildrenCount = 0;
      let canLoadCalled = false;
      let childCompLoaded = false;

      const routes: Route[] = [
        {
          path: 'lazy',
          canLoad: [
            () => {
              canLoadCalled = true;
              return false;
            },
          ],
          loadChildren: () => {
            loadChildrenCount++;
            return Promise.resolve([
              {
                path: 'child',
                loadComponent: () => {
                  childCompLoaded = true;
                  return Promise.resolve(ComponentB);
                },
              },
            ]);
          },
        },
      ];
      const {router, preload} = await setup(routes);

      await preload('/lazy/child');

      expect(loadChildrenCount).toBe(1);
      expect(canLoadCalled).toBeFalse();
      expect(childCompLoaded).toBeTrue();

      // Navigating afterwards reuses cached lazy routes.
      await router.navigateByUrl('/lazy/child');
      expect(loadChildrenCount).toBe(1);
    });

    it('preloads loadConfig and loadComponent in parallel without instantiating Route.providers', async () => {
      const configGate = deferred<void>();
      const compGate = deferred<void>();
      let configStarted = false;
      let compStarted = false;
      let parentProviderInitialized = false;
      let lazyProviderInitialized = false;
      let resolverCalled = false;
      let resourcesCalled = false;

      const routes: Route[] = [
        {
          path: 'parent',
          providers: [
            provideEnvironmentInitializer(() => {
              parentProviderInitialized = true;
            }),
          ],
          children: [
            {
              path: 'feature',
              loadComponent: async () => {
                compStarted = true;
                await compGate.promise;
                return ComponentA;
              },
              loadConfig: async () => {
                configStarted = true;
                await configGate.promise;
                return {
                  providers: [
                    provideEnvironmentInitializer(() => {
                      lazyProviderInitialized = true;
                    }),
                  ],
                  resolve: {
                    data: () => {
                      resolverCalled = true;
                      return 'resolved';
                    },
                  },
                  resources: () => {
                    resourcesCalled = true;
                    return {item: resource({loader: async () => 'val'})};
                  },
                };
              },
            },
          ],
        },
      ];
      const {router, preload} = await setup(routes);

      const preloadPromise = preload('/parent/feature');
      await timeout(0);

      // Both loaders start concurrently before either resolves.
      expect(compStarted).toBeTrue();
      expect(configStarted).toBeTrue();

      configGate.resolve();
      compGate.resolve();
      await preloadPromise;

      // Code-only preload must not run data loaders or instantiate Route.providers injectors.
      expect(parentProviderInitialized).toBeFalse();
      expect(lazyProviderInitialized).toBeFalse();
      expect(resolverCalled).toBeFalse();
      expect(resourcesCalled).toBeFalse();

      // Subsequent real navigation still hydrates providers and runs resolvers/resources.
      await router.navigateByUrl('/parent/feature');
      expect(parentProviderInitialized).toBeTrue();
      expect(lazyProviderInitialized).toBeTrue();
      expect(resolverCalled).toBeTrue();
      expect(resourcesCalled).toBeTrue();
    });

    it('starts parent loadComponent in parallel with loadChildren when componentLoadStrategy is onMatch', async () => {
      const childrenGate = deferred<Route[]>();
      let parentCompStarted = false;

      const routes: Route[] = [
        {
          path: 'parent',
          loadComponent: async () => {
            parentCompStarted = true;
            return ComponentA;
          },
          loadChildren: () => childrenGate.promise,
        },
      ];
      const {preload} = await setup(routes, {componentLoadStrategy: 'onMatch'});

      const preloadPromise = preload('/parent/child');
      await timeout(0);

      expect(parentCompStarted).toBeTrue();

      childrenGate.resolve([{path: 'child', component: ComponentB}]);
      await preloadPromise;
    });

    it('skips loadComponent when includeComponents is false while still loading route configs and data', async () => {
      let componentLoaded = false;
      let loadChildrenCalled = false;
      let loadConfigCalled = false;
      let resolverCalled = false;
      let resourceLoaded = false;

      const routes: Route[] = [
        {
          path: 'lazy',
          loadComponent: () => {
            componentLoaded = true;
            return Promise.resolve(ComponentA);
          },
          loadChildren: () => {
            loadChildrenCalled = true;
            return Promise.resolve([
              {
                path: 'detail',
                loadComponent: () => {
                  componentLoaded = true;
                  return Promise.resolve(ComponentB);
                },
                loadConfig: async () => {
                  loadConfigCalled = true;
                  return {
                    resolve: {
                      item: () => {
                        resolverCalled = true;
                        return 'resolved';
                      },
                    },
                    resources: () => ({
                      detail: resource({
                        loader: async () => {
                          resourceLoaded = true;
                          return 'loaded';
                        },
                      }),
                    }),
                  };
                },
              },
            ]);
          },
        },
      ];
      const {preload} = await setup(routes, {componentLoadStrategy: 'onMatch'});

      await preload('/lazy/detail', {includeComponents: false, includeData: true});

      expect(componentLoaded).toBeFalse();
      expect(loadChildrenCalled).toBeTrue();
      expect(loadConfigCalled).toBeTrue();
      expect(resolverCalled).toBeTrue();
      expect(resourceLoaded).toBeTrue();
    });

    it('follows static and functional redirectTo routes', async () => {
      let targetLoaded = false;
      const routes: Route[] = [
        {path: 'old', redirectTo: '/mid', pathMatch: 'full'},
        {path: 'mid', redirectTo: () => '/target', pathMatch: 'full'},
        {
          path: 'target',
          loadComponent: () => {
            targetLoaded = true;
            return Promise.resolve(ComponentA);
          },
        },
      ];
      const {preload} = await setup(routes);

      await preload('/old');

      expect(targetLoaded).toBeTrue();
    });
  });

  describe('canMatch handling', () => {
    it('executes canMatch guards by default and follows canMatch redirects', async () => {
      let loadedBranch: string | null = null;

      const routes: Route[] = [
        {
          path: 'feature',
          canMatch: [() => false],
          loadComponent: () => {
            loadedBranch = 'first';
            return Promise.resolve(ComponentA);
          },
        },
        {
          path: 'feature',
          canMatch: [() => new RedirectCommand(inject(Router).parseUrl('/actual'))],
          loadComponent: () => {
            loadedBranch = 'second';
            return Promise.resolve(ComponentA);
          },
        },
        {
          path: 'actual',
          loadComponent: () => {
            loadedBranch = 'actual';
            return Promise.resolve(ComponentB);
          },
        },
      ];
      const {preload} = await setup(routes);

      await preload('/feature');

      expect<string | null>(loadedBranch).toBe('actual');
    });

    it('skips canMatch guards when skipCanMatch is true', async () => {
      let canMatchCalled = false;
      let firstBranchLoaded = false;

      const routes: Route[] = [
        {
          path: 'feature',
          canMatch: [
            () => {
              canMatchCalled = true;
              return false;
            },
          ],
          loadComponent: () => {
            firstBranchLoaded = true;
            return Promise.resolve(ComponentA);
          },
        },
        {
          path: 'feature',
          component: ComponentB,
        },
      ];
      const {preload} = await setup(routes);

      await preload('/feature', {skipCanMatch: true});

      expect(canMatchCalled).toBeFalse();
      expect(firstBranchLoaded).toBeTrue();
    });
  });

  describe('data and resource preloading (includeData: true)', () => {
    it('runs resolvers without executing canActivate and hydrates Route.providers', async () => {
      const TOKEN = new InjectionToken<string>('TOKEN');
      let canActivateCalled = false;
      let resolvedValue: string | null = null;

      const routes: Route[] = [
        {
          path: 'resolved',
          providers: [{provide: TOKEN, useValue: 'from-route-provider'}],
          canActivate: [
            () => {
              canActivateCalled = true;
              return false;
            },
          ],
          resolve: {
            item: () => {
              resolvedValue = inject(TOKEN);
              return resolvedValue;
            },
          },
          component: ComponentA,
        },
      ];
      const {preload} = await setup(routes);

      await preload('/resolved', {includeData: true});

      expect(canActivateCalled).toBeFalse();
      expect<string | null>(resolvedValue).toBe('from-route-provider');
    });

    it('runs resolvers and resources in parallel while keeping ctx.data()-dependent resources pending until resolved', async () => {
      const resolverGate = deferred<string>();
      const independentDone = deferred<void>();
      const order: string[] = [];
      let receivedData: Record<string, unknown> | undefined;

      const routes: Route[] = [
        {
          path: 'parallel/:id',
          component: ComponentA,
          resolve: {
            fromResolver: async () => {
              order.push('resolver:start');
              const val = await resolverGate.promise;
              order.push('resolver:end');
              return val;
            },
          },
          resources: (ctx) => ({
            independent: resource({
              params: () => ctx.params()['id'],
              loader: async ({params: id}) => {
                order.push(`independent:${id}`);
                independentDone.resolve();
                return `ind-${id}`;
              },
            }),
            dependent: resource({
              params: () => ctx.data(),
              loader: async ({params: data}) => {
                order.push(`dependent:${data['fromResolver']}`);
                receivedData = data;
                return data['fromResolver'];
              },
            }),
          }),
        },
      ];
      const {preload} = await setup(routes);

      const preloadPromise = preload('/parallel/7', {includeData: true});
      await independentDone.promise;

      // Independent resource completes while the resolver is still pending; dependent waits.
      expect(order).toEqual(['resolver:start', 'independent:7']);
      expect(receivedData).toBeUndefined();

      resolverGate.resolve('hello');
      await preloadPromise;

      expect(order).toEqual(['resolver:start', 'independent:7', 'resolver:end', 'dependent:hello']);
      expect(receivedData?.['fromResolver']).toBe('hello');
    });

    it('handles EMPTY resolvers without deadlocking concurrent resources waiting on ctx.data()', async () => {
      let resourceDestroyed = false;
      let waitingLoaderCalled = false;

      const routes: Route[] = [
        {
          path: 'parent',
          resolve: {data: () => EMPTY},
          resources: (ctx) => {
            inject(DestroyRef).onDestroy(() => {
              resourceDestroyed = true;
            });
            return {
              waiting: resource({
                params: () => ctx.data(),
                loader: async ({params}) => {
                  waitingLoaderCalled = true;
                  return params;
                },
              }),
            };
          },
          children: [
            {
              path: 'child',
              component: ComponentB,
            },
          ],
        },
      ];
      const {preload} = await setup(routes);

      await expectAsync(preload('/parent/child', {includeData: true})).toBeResolved();
      expect(waitingLoaderCalled).toBeFalse();
      expect(resourceDestroyed).toBeTrue();
    });

    it('follows resolver RedirectCommand and destroys in-flight resources from the redirected route', async () => {
      const oldResourceStarted = deferred<void>();
      let oldResourceAborted = false;
      let oldInjectorDestroyed = false;
      let targetResourceLoaded = false;

      const routes: Route[] = [
        {
          path: 'old',
          component: ComponentA,
          resolve: {
            redirect: async () => {
              const router = inject(Router);
              await oldResourceStarted.promise;
              return new RedirectCommand(router.parseUrl('/target'));
            },
          },
          resources: () => {
            inject(DestroyRef).onDestroy(() => {
              oldInjectorDestroyed = true;
            });
            return {
              slow: resource({
                loader: async ({abortSignal}) => {
                  abortSignal.addEventListener('abort', () => {
                    oldResourceAborted = true;
                  });
                  oldResourceStarted.resolve();
                  await timeout(100);
                  return 'old';
                },
              }),
            };
          },
        },
        {
          path: 'target',
          component: ComponentB,
          resources: () => ({
            item: resource({
              loader: async () => {
                targetResourceLoaded = true;
                return 'target';
              },
            }),
          }),
        },
      ];
      const {preload} = await setup(routes);

      await preload('/old', {includeData: true});

      expect(oldInjectorDestroyed).toBeTrue();
      expect(oldResourceAborted).toBeTrue();
      expect(targetResourceLoaded).toBeTrue();
    });

    it('waits for non-blocking resources before destroying transient injectors and absorbs their errors', async () => {
      let abortedBeforeCompletion = false;
      let nonBlockingCompleted = false;
      let transientDestroyed = false;

      const routes: Route[] = [
        {
          path: 'non-blocking',
          component: ComponentA,
          resources: () => {
            inject(DestroyRef).onDestroy(() => {
              transientDestroyed = true;
            });
            return {
              good: nonBlocking(
                resource({
                  loader: async ({abortSignal}) => {
                    abortSignal.addEventListener('abort', () => {
                      abortedBeforeCompletion ||= !nonBlockingCompleted;
                    });
                    await timeout(10);
                    nonBlockingCompleted = true;
                    return 'ok';
                  },
                }),
              ),
              bad: nonBlocking(
                resource({
                  loader: async () => {
                    throw new Error('non-blocking failure');
                  },
                }),
              ),
            };
          },
        },
      ];
      const {preload} = await setup(routes);

      await expectAsync(preload('/non-blocking', {includeData: true})).toBeResolved();
      expect(nonBlockingCompleted).toBeTrue();
      expect(abortedBeforeCompletion).toBeFalse();
      expect(transientDestroyed).toBeTrue();
    });
  });

  describe('active route isolation and reuse', () => {
    it('skips resolvers and resources on unchanged reused ancestors while forwarding their live resources to new children', async () => {
      let orgResolverCalls = 0;
      let orgResourcesFnCalls = 0;
      let orgLoaderCalls = 0;
      let liveOrgDestroyed = false;
      let settingsReceivedOrg: unknown;
      let settingsReceivedOrgData: unknown;

      const routes: Route[] = [
        {
          path: 'org/:orgId',
          component: OrgShellCmp,
          resolve: {
            orgTitle: (route: ActivatedRouteSnapshot) => {
              orgResolverCalls++;
              return `title-${route.params['orgId']}`;
            },
          },
          resources: (ctx) => {
            orgResourcesFnCalls++;
            inject(DestroyRef).onDestroy(() => {
              liveOrgDestroyed = true;
            });
            return {
              org: resource({
                params: () => ctx.params()['orgId'],
                loader: async ({params: orgId}) => {
                  orgLoaderCalls++;
                  return `org-${orgId}`;
                },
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
                  params: () => ({
                    org: ctx.resources()['org']?.value(),
                    orgTitle: ctx.data()['orgTitle'],
                  }),
                  loader: async ({params}) => {
                    settingsReceivedOrg = params.org;
                    settingsReceivedOrgData = params.orgTitle;
                    return `settings:${params.org}`;
                  },
                }),
              }),
            },
          ],
        },
      ];

      const {harness, router, preload} = await setup(routes);
      await harness.navigateByUrl('/org/acme/dashboard');

      expect(orgResolverCalls).toBe(1);
      expect(orgResourcesFnCalls).toBe(1);
      expect(orgLoaderCalls).toBe(1);

      const liveOrgRoute = router.routerState.root.firstChild!;

      await preload('/org/acme/settings', {includeData: true});

      // Unchanged reused ancestor must not re-run resolvers or resources, nor be destroyed.
      expect(orgResolverCalls).toBe(1);
      expect(orgResourcesFnCalls).toBe(1);
      expect(orgLoaderCalls).toBe(1);
      expect(liveOrgDestroyed).toBeFalse();

      // Newly entering child still received the live ancestor's resource value.
      expect(settingsReceivedOrg).toBe('org-acme');
      expect(liveOrgRoute.resources?.['org']?.value()).toBe('org-acme');
      expect(harness.routeNativeElement?.querySelector('.org')?.textContent).toBe('org-acme');
      expect(
        settingsReceivedOrgData === 'title-acme' || settingsReceivedOrgData === undefined,
      ).toBeTrue();
    });

    it('runs param-changed reused routes in transient injectors without mutating or freezing active routes', async () => {
      const preloadedOrgs: string[] = [];
      let childSeenOrg: unknown;
      let liveOrgDestroyed = false;
      let transientOrgDestroyed = false;

      const routes: Route[] = [
        {
          path: 'org/:orgId',
          component: OrgShellCmp,
          resources: (ctx) => {
            const initialOrgId = ctx.params()['orgId'];
            inject(DestroyRef).onDestroy(() => {
              if (initialOrgId === 'beta') {
                transientOrgDestroyed = true;
              } else {
                liveOrgDestroyed = true;
              }
            });
            return {
              org: resource({
                params: () => ctx.params()['orgId'],
                loader: async ({params: orgId}) => {
                  preloadedOrgs.push(orgId);
                  await timeout(5);
                  return `org-${orgId}`;
                },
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
                  params: () => ctx.resources()['org']?.value(),
                  loader: async ({params: org}) => {
                    childSeenOrg = org;
                    return `settings:${org}`;
                  },
                }),
              }),
            },
          ],
        },
      ];

      const {harness, router, preload} = await setup(routes);
      await harness.navigateByUrl('/org/acme/dashboard');
      expect(harness.routeNativeElement?.querySelector('.org')?.textContent).toBe('org-acme');

      const liveOrgRoute = router.routerState.root.firstChild!;

      // Preload a different orgId on the same reused route.
      await preload('/org/beta/settings', {includeData: true});

      // Preload loaded beta in a transient injector, passed beta to child, and cleaned it up.
      expect(preloadedOrgs).toEqual(['acme', 'beta']);
      expect(childSeenOrg).toBe('org-beta');
      expect(transientOrgDestroyed).toBeTrue();

      // The active route for acme must stay completely untouched and unfrozen.
      expect(liveOrgDestroyed).toBeFalse();
      expect(liveOrgRoute.snapshot.params['orgId']).toBe('acme');
      expect(liveOrgRoute.resources?.['org']?.value()).toBe('org-acme');
      expect(harness.routeNativeElement?.querySelector('.org')?.textContent).toBe('org-acme');

      // Manual reload on the active resource still succeeds (it is not stuck frozen) and fetches
      // acme (proving the live route's paramsSignal was not flipped to beta).
      expect((liveOrgRoute.resources?.['org'] as any).reload()).toBeTrue();
      await timeout(10);
      expect(preloadedOrgs).toEqual(['acme', 'beta', 'acme']);
    });

    it('re-runs reused ancestor resources in a transient injector when queryParams change', async () => {
      const seenProjects: string[] = [];
      let childSeenProject: unknown;

      const routes: Route[] = [
        {
          path: 'org',
          component: OrgShellCmp,
          resources: (ctx) => ({
            org: resource({
              params: () => ctx.queryParams()['project'],
              loader: async ({params: project}) => {
                seenProjects.push(project);
                return `proj-${project}`;
              },
            }),
          }),
          children: [
            {path: 'dashboard', component: ComponentA},
            {
              path: 'settings',
              component: ComponentB,
              resources: (ctx) => ({
                settings: resource({
                  params: () => ctx.resources()['org']?.value(),
                  loader: async ({params: org}) => {
                    childSeenProject = org;
                    return org;
                  },
                }),
              }),
            },
          ],
        },
      ];

      const {harness, preload} = await setup(routes);
      await harness.navigateByUrl('/org/dashboard?project=p1');
      expect(harness.routeNativeElement?.querySelector('.org')?.textContent).toBe('proj-p1');

      await preload('/org/settings?project=p2', {includeData: true});

      expect(seenProjects).toEqual(['p1', 'p2']);
      expect(childSeenProject).toBe('proj-p2');
      expect(harness.routeNativeElement?.querySelector('.org')?.textContent).toBe('proj-p1');
    });

    it('does not reuse or mutate routes stored by a custom RouteReuseStrategy', async () => {
      let storedHandle: DetachedRouteHandle | null = null;
      let retrieveCalled = false;

      class StoringReuseStrategy implements RouteReuseStrategy {
        shouldDetach(): boolean {
          return true;
        }
        store(_route: ActivatedRouteSnapshot, handle: DetachedRouteHandle | null): void {
          if (handle) {
            storedHandle = handle;
          }
        }
        shouldAttach(): boolean {
          return storedHandle !== null;
        }
        retrieve(): DetachedRouteHandle | null {
          retrieveCalled = true;
          return storedHandle;
        }
        shouldReuseRoute(future: ActivatedRouteSnapshot, curr: ActivatedRouteSnapshot): boolean {
          return future.routeConfig === curr.routeConfig;
        }
      }

      TestBed.configureTestingModule({
        providers: [
          provideRouter(
            [
              {path: '', component: RootCmp},
              {
                path: 'reused',
                component: ComponentA,
                resources: () => ({item: resource({loader: async () => 'x'})}),
              },
            ],
            withRouterResources(),
          ),
          {provide: RouteReuseStrategy, useClass: StoringReuseStrategy},
        ],
      });
      const harness = await RouterTestingHarness.create();
      const router = TestBed.inject(Router);
      const injector = TestBed.inject(EnvironmentInjector);

      await harness.navigateByUrl('/reused');
      await harness.navigateByUrl('/');
      expect(storedHandle).not.toBeNull();

      const routeBeforePreload = (storedHandle as any).route.value;
      retrieveCalled = false;

      const preloadRoute = runInInjectionContext(injector, () => injectPreloadRoute());
      await preloadRoute('/reused', {includeData: true});

      expect(retrieveCalled).toBeFalse();
      expect((storedHandle as any).route.value).toBe(routeBeforePreload);
      expect(routeBeforePreload.pending?.()).toBeFalsy();
      expect(router.url).toBe('/');
    });
  });

  describe('concurrency, cancellation, and error handling', () => {
    it('supports concurrent preloads for different URLs and deduplicates identical requests', async () => {
      let aCalls = 0;
      let bCalls = 0;

      const routes: Route[] = [
        {
          path: 'a',
          component: ComponentA,
          resolve: {
            data: async () => {
              aCalls++;
              await timeout(10);
              return 'a';
            },
          },
        },
        {
          path: 'b',
          component: ComponentB,
          resolve: {
            data: async () => {
              bCalls++;
              await timeout(10);
              return 'b';
            },
          },
        },
      ];
      const {preload} = await setup(routes);

      await Promise.all([
        preload('/a', {includeData: true}),
        preload('/a', {includeData: true}),
        preload('/b', {includeData: true}),
      ]);

      expect(aCalls).toBe(1);
      expect(bCalls).toBe(1);

      // Subsequent call after settlement runs again (no router-side data cache).
      await preload('/a', {includeData: true});
      expect(aCalls).toBe(2);
    });

    it('unsubscribes in-flight Observable resolvers and destroys transient resource injectors when all callers abort', async () => {
      const resourceStarted = deferred<void>();
      let resolverUnsubscribed = false;
      let resourceAborted = false;
      let injectorDestroyed = false;
      const controller = new AbortController();

      const routes: Route[] = [
        {
          path: 'abortable',
          component: ComponentA,
          resolve: {
            data: () =>
              new Observable(() => () => {
                resolverUnsubscribed = true;
              }),
          },
          resources: () => {
            inject(DestroyRef).onDestroy(() => {
              injectorDestroyed = true;
            });
            return {
              item: resource({
                loader: async ({abortSignal}) => {
                  abortSignal.addEventListener('abort', () => {
                    resourceAborted = true;
                  });
                  resourceStarted.resolve();
                  await timeout(100);
                  return 'done';
                },
              }),
            };
          },
        },
      ];
      const {preload} = await setup(routes);

      const preloadPromise = preload('/abortable', {
        includeData: true,
        signal: controller.signal,
      });
      await resourceStarted.promise;
      controller.abort();
      await expectAsync(preloadPromise).toBeResolved();

      expect(resolverUnsubscribed).toBeTrue();
      expect(resourceAborted).toBeTrue();
      expect(injectorDestroyed).toBeTrue();
    });

    it('does not abort a shared preload while another caller is still interested', async () => {
      let resolverCompleted = false;
      const controller = new AbortController();

      const routes: Route[] = [
        {
          path: 'shared',
          component: ComponentA,
          resolve: {
            data: async () => {
              await timeout(10);
              resolverCompleted = true;
              return 'data';
            },
          },
        },
      ];
      const {preload} = await setup(routes);

      const p1 = preload('/shared', {includeData: true, signal: controller.signal});
      const p2 = preload('/shared', {includeData: true});
      controller.abort();

      await Promise.all([p1, p2]);
      expect(resolverCompleted).toBeTrue();
    });

    it('does not emit navigation events, alter router state, or interfere with an in-flight navigation', async () => {
      const events: Event[] = [];
      const routes: Route[] = [
        {path: '', component: RootCmp},
        {
          path: 'slow',
          component: ComponentA,
          resolve: {
            data: async () => {
              await timeout(20);
              return 'slow';
            },
          },
        },
        {
          path: 'preloaded',
          component: ComponentB,
          resolve: {data: () => 'preloaded'},
        },
      ];
      const {router, preload} = await setup(routes);
      router.events.subscribe((e) => events.push(e));

      await preload('/preloaded', {includeData: true});
      expect(events.filter((e) => e instanceof NavigationStart).length).toBe(0);
      expect(router.url).toBe('/');
      expect(router.currentNavigation()).toBeNull();

      const nav = router.navigateByUrl('/slow');
      const pre = preload('/preloaded', {includeData: true});

      await expectAsync(nav).toBeResolvedTo(true);
      await pre;

      expect(router.url).toBe('/slow');
      expect(events.filter((e) => e instanceof NavigationEnd).length).toBe(1);
    });

    it('absorbs non-redirect errors (no match, resolver error, blocking resource error, redirect loop)', async () => {
      const warnSpy = spyOn(console, 'warn');
      const routes: Route[] = [
        {
          path: 'bad-resolver',
          component: ComponentA,
          resolve: {
            data: () => Promise.reject(new Error('boom')),
          },
        },
        {
          path: 'bad-resource',
          component: ComponentA,
          resources: () => ({
            item: resource({
              loader: async () => {
                throw new Error('resource boom');
              },
            }),
          }),
        },
        {
          path: 'loop',
          component: ComponentA,
          resolve: {
            r: () => new RedirectCommand(inject(Router).parseUrl('/loop')),
          },
        },
      ];
      const {preload} = await setup(routes);

      await expectAsync(preload('/does-not-exist')).toBeResolved();
      await expectAsync(preload('/bad-resolver', {includeData: true})).toBeResolved();
      await expectAsync(preload('/bad-resource', {includeData: true})).toBeResolved();
      await expectAsync(preload('/loop', {includeData: true})).toBeResolved();
      expect(warnSpy).toHaveBeenCalledTimes(4);
    });
  });
});
