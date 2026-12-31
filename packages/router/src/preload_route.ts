/**
 * @license
 * Copyright Google LLC All Rights Reserved.
 *
 * Use of this source code is governed by an MIT-style license that can be
 * found in the LICENSE file at https://angular.dev/license
 */

import {DestroyRef, EnvironmentInjector, inject, Service} from '@angular/core';
import {Observable, of} from 'rxjs';

import {createRouterState} from './create_router_state';
import {RedirectCommand} from './models';
import {
  isNavigationCancelingError,
  isRedirectingNavigationCancelingError,
  redirectingNavigationError,
} from './navigation_canceling_error';
import {
  type NavigationTransition,
  NavigationTransitions,
  rollbackState,
} from './navigation_transition';
import {loadComponents} from './operators/load_components';
import {resolveData} from './operators/resolve_data';
import {MAX_ALLOWED_REDIRECTS, recognize} from './recognize';
import {DefaultRouteReuseStrategy} from './route_reuse_strategy';
import {Router} from './router';
import {ROUTER_CONFIGURATION} from './router_config';
import {RouterConfigLoader} from './router_config_loader';
import {ChildrenOutletContexts} from './router_outlet_context';
import {DEFAULT_PARAMS_INHERITANCE_STRATEGY} from './router_state';
import {StateManager} from './statemanager/state_manager';
import {UrlHandlingStrategy} from './url_handling_strategy';
import {UrlSerializer, UrlTree} from './url_tree';
import {takeUntilAbort} from './utils/abort_signal_to_observable';
import {getAllRouteGuards} from './utils/preactivation';

/**
 * Options for the function returned by `injectPreloadRoute`.
 */
export interface PreloadRouteOptions {
  /** Stops the preload. Code that is already being downloaded still finishes loading. */
  signal?: AbortSignal;

  /**
   * Whether to load the components of the matched routes (`loadComponent`).
   *
   * `loadChildren` and `loadConfig` always run because the Router needs them to match the URL and
   * to find the resolvers and resources of a route.
   *
   * @default true
   */
  includeComponents?: boolean;

  /**
   * Whether to run resolvers and `resources` for the matched routes.
   *
   * Resolvers run only for routes a navigation from the current router state would re-run
   * (respecting `runGuardsAndResolvers`). `resources` run for every matched route in a transient
   * injector so active routes are never modified.
   *
   * The Router does not keep the results for the navigation that follows, so this only helps when
   * the requests go through a cache in the data layer, such as an HTTP cache or a data fetching
   * library. Resolvers and resources also run for routes the user may not be allowed to activate
   * because `canActivate` guards do not run, so do not enable this for data loading that has side
   * effects.
   *
   * @default false
   */
  includeData?: boolean;
}

/**
 * A function that preloads a URL. Created with `injectPreloadRoute`.
 */
export type PreloadRouteFn = (
  url: string | UrlTree,
  options?: PreloadRouteOptions,
) => Promise<void>;

/**
 * Creates a function that preloads a URL so that a later navigation to it is faster.
 *
 * Call `injectPreloadRoute` in an injection context. The function it returns can be called at
 * any time, for example from a `mouseenter` handler.
 *
 * Preloading applies `UrlHandlingStrategy` (`merge`, `shouldProcessUrl` and `extract`) and matches
 * the URL the same way a navigation does, including `canMatch` guards and redirects, then loads
 * the lazy code of the matched routes (`loadChildren`, `loadConfig` and `loadComponent`). With
 * `includeData` it also runs their resolvers (for routes a navigation from the current state would
 * re-run) and `resources` (for every matched route in a transient injector). It does not run
 * `canActivate`, `canActivateChild` or `canDeactivate` guards, does not activate any route, does
 * not emit navigation events and does not change `Router.url` or the current `RouterState`. Lazy
 * config and component loads still emit `RouteConfigLoadStart` and `RouteConfigLoadEnd` on
 * `Router.events`, matching `RouterPreloader`.
 *
 * The returned promise resolves when preloading is done and never rejects. A URL that cannot be
 * preloaded is reported with a warning in development mode.
 *
 * @usageNotes
 * ```ts
 * @Component({...})
 * export class Link {
 *   private readonly preloadRoute = injectPreloadRoute();
 *
 *   onMouseEnter(url: string) {
 *     this.preloadRoute(url);
 *   }
 * }
 * ```
 */
export function injectPreloadRoute(): PreloadRouteFn {
  const runner = inject(RoutePreloadRunner);
  return (url, options) => runner.preload(url, options);
}

type PreloadTransition = Pick<
  NavigationTransition,
  'targetSnapshot' | 'targetRouterState' | 'newlyCreatedRoutes' | 'guards'
>;

/**
 * Runs the steps of a navigation that load code and data, built from the same functions the
 * navigation uses, then rolls back the way a cancelled navigation does.
 */
@Service()
class RoutePreloadRunner {
  private readonly router = inject(Router);
  private readonly transitions = inject(NavigationTransitions);
  private readonly stateManager = inject(StateManager);
  private readonly injector = inject(EnvironmentInjector);
  private readonly destroyRef = inject(DestroyRef);
  private readonly configLoader = inject(RouterConfigLoader);
  private readonly urlSerializer = inject(UrlSerializer);
  private readonly urlHandlingStrategy = inject(UrlHandlingStrategy);
  private readonly rootContexts = inject(ChildrenOutletContexts);
  private readonly options = inject(ROUTER_CONFIGURATION, {optional: true}) ?? {};
  // Always create fresh `ActivatedRoute`s so `shouldAttach`/`retrieve` on a custom
  // `RouteReuseStrategy` never hands back or mutates a stored `DetachedRouteHandle`.
  private readonly noReuse = inject(DefaultRouteReuseStrategy);

  async preload(url: string | UrlTree, options: PreloadRouteOptions = {}): Promise<void> {
    if (options.signal?.aborted || this.injector.destroyed) {
      return;
    }
    const cleanup = this.router.injectorCleanup;
    if (cleanup) {
      cleanup.preloadsInFlight++;
    }
    try {
      await this.run(url, options);
    } finally {
      if (
        cleanup &&
        --cleanup.preloadsInFlight === 0 &&
        cleanup.pending &&
        !this.injector.destroyed &&
        this.transitions.currentTransition === null
      ) {
        cleanup.cleanup(
          this.router.routeReuseStrategy,
          this.router.routerState,
          this.router.config,
        );
      }
    }
  }

  private async run(url: string | UrlTree, options: PreloadRouteOptions): Promise<void> {
    const {signal, includeComponents = true, includeData = false} = options;
    const paramsInheritanceStrategy =
      this.options.paramsInheritanceStrategy ?? DEFAULT_PARAMS_INHERITANCE_STRATEGY;
    const currentRawUrl = this.stateManager.getRawUrlTree();
    // `Router.parseUrl` never throws: like a navigation, an invalid URL is treated as `/`.
    let nextUrl = typeof url === 'string' ? this.router.parseUrl(url) : url;

    for (let redirects = 0; !signal?.aborted && !this.injector.destroyed; redirects++) {
      let urlTree = nextUrl;
      const controller = new AbortController();
      const abort = () => controller.abort();
      signal?.addEventListener('abort', abort);
      const removeDestroyListener = this.destroyRef.onDestroy(abort);
      let t: PreloadTransition | undefined;
      try {
        const rawUrl = this.urlHandlingStrategy.merge(nextUrl, currentRawUrl);
        if (!this.urlHandlingStrategy.shouldProcessUrl(rawUrl)) {
          return;
        }
        urlTree = this.urlHandlingStrategy.extract(rawUrl);

        const {state: targetSnapshot} = await recognize(
          this.injector,
          this.configLoader,
          this.transitions.rootComponentType,
          this.router.config,
          urlTree,
          this.urlSerializer,
          paramsInheritanceStrategy,
          controller.signal,
          // Start loading components while the configs of the matched routes load.
          !includeComponents
            ? 'deferred'
            : this.options.componentLoadStrategy === 'onMatch'
              ? 'onMatch'
              : 'onRecognize',
        );
        const {newlyCreatedRoutes, state: targetRouterState} = createRouterState(
          this.noReuse,
          targetSnapshot,
        );
        t = {
          targetSnapshot,
          targetRouterState,
          newlyCreatedRoutes,
          guards: includeData
            ? getAllRouteGuards(targetSnapshot, this.router.routerState.snapshot, this.rootContexts)
            : {canActivateChecks: [], canDeactivateChecks: []},
        };

        let work$: Observable<PreloadTransition> = of(t);
        if (includeData) {
          work$ = work$.pipe(resolveData(paramsInheritanceStrategy));
        }
        if (includeComponents) {
          work$ = work$.pipe(loadComponents(this.configLoader));
        }
        if (includeData) {
          work$ = this.transitions.runWithResources(t, work$, controller.signal, true);
        }
        await new Promise<void>((resolve, reject) => {
          work$
            .pipe(takeUntilAbort(controller.signal))
            .subscribe({error: reject, complete: resolve});
        });
        return;
      } catch (e) {
        if (controller.signal.aborted) {
          return;
        }
        if (e instanceof RedirectCommand) {
          e = redirectingNavigationError(this.urlSerializer, e);
        }
        if (isRedirectingNavigationCancelingError(e)) {
          if (redirects < MAX_ALLOWED_REDIRECTS) {
            nextUrl = e.url;
            continue;
          }
        } else if (isNavigationCancelingError(e)) {
          return;
        }
        if (typeof ngDevMode === 'undefined' || ngDevMode) {
          console.warn(`Unable to preload '${this.urlSerializer.serialize(urlTree)}'.`, e);
        }
        return;
      } finally {
        signal?.removeEventListener('abort', abort);
        removeDestroyListener();
        // Abort first so that work still in flight stops instead of using a destroyed injector.
        controller.abort();
        if (t) {
          rollbackState(t, /* resetFutureSnapshots */ false);
        }
      }
    }
  }
}
