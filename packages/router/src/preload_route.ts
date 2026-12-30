/**
 * @license
 * Copyright Google LLC All Rights Reserved.
 *
 * Use of this source code is governed by an MIT-style license that can be
 * found in the LICENSE file at https://angular.dev/license
 */

import {DestroyRef, EnvironmentInjector, inject, Injectable} from '@angular/core';

import {isRedirectingNavigationCancelingError} from './navigation_canceling_error';
import {NavigationTransitions} from './navigation_transition';
import {loadSnapshotComponents} from './operators/load_components';
import {flattenRouteTree, resolvePreloadData} from './operators/resolve_data';
import {MAX_ALLOWED_REDIRECTS, recognize} from './recognize';
import {Router} from './router';
import {ROUTER_CONFIGURATION} from './router_config';
import {RouterConfigLoader} from './router_config_loader';
import {ROUTER_RESOURCES_FEATURE} from './router_resource_feature';
import {
  ActivatedRoute,
  ActivatedRouteSnapshot,
  DEFAULT_PARAMS_INHERITANCE_STRATEGY,
  equalParamsAndUrlSegments,
  RouterStateSnapshot,
} from './router_state';
import {UrlSerializer, UrlTree} from './url_tree';
import {shallowEqual} from './utils/collection';
import {shouldRunGuardsAndResolvers} from './utils/preactivation';
import {nodeChildrenAsMap, TreeNode} from './utils/tree';

/**
 * Options for the preload function returned by `injectPreloadRoute`.
 *
 * @developerPreview 22.4
 */
export interface PreloadRouteOptions {
  /**
   * Aborts the preload. Note that preloads of the same URL and options are shared: the underlying
   * work is only aborted once every caller has aborted.
   */
  signal?: AbortSignal;

  /**
   * Whether to preload matched lazy components (`loadComponent`).
   *
   * Route configuration loaders (`loadChildren` and `loadConfig`) still execute so the destination
   * route tree can be matched. Set to `false` to skip downloading component chunks (for example,
   * to warm route configurations or data without loading components).
   *
   * @default true
   */
  includeComponents?: boolean;

  /**
   * Whether to also execute matched `resolve` resolvers and `resources` (when
   * `withRouterResources()` is configured).
   *
   * The router does not cache resolver or resource results across navigations; the benefit of data
   * preloading comes from caches in the application's data layer (such as an HTTP cache or
   * data-fetching library).
   *
   * @default false
   */
  includeData?: boolean;

  /**
   * Whether to skip `canMatch` guards during preloading.
   *
   * By default, `canMatch` guards run so routes sharing a path match the same branch that
   * navigation would select. Set to `true` to bypass `canMatch` guards and match purely by URL
   * structure.
   *
   * @default false
   */
  skipCanMatch?: boolean;
}

/**
 * A function that preloads a route. Created with `injectPreloadRoute`.
 *
 * @developerPreview 22.4
 */
export type PreloadRouteFn = (
  url: string | UrlTree,
  options?: PreloadRouteOptions,
) => Promise<void>;

/**
 * Creates a function that preloads a route so that navigating to it later is faster.
 *
 * Must be called in an injection context. The returned function can be called at any time, which
 * makes it usable from event handlers such as `mouseenter` or `click`.
 *
 * Preloading performs the work that can be done ahead of time for a URL:
 *
 * 1. Loads the dynamic imports needed to render the route (`loadChildren`, `loadConfig`, and
 *    `loadComponent`).
 * 2. When `includeData: true` is passed, executes matched route resolvers and `resources` (when
 *    `withRouterResources()` is configured) in parallel using transient route injectors.
 *
 * Preloading never activates the route, never emits navigation events, and does not affect
 * `Router.url`, the current `RouterState`, or an in-flight navigation. Concurrent preloads do not
 * cancel each other, and concurrent calls for the same URL and options share a single preload.
 *
 * @usageNotes
 * ```ts
 * @Component({...})
 * export class LinkComponent {
 *   private readonly preloadRoute = injectPreloadRoute();
 *
 *   onHover(url: string) {
 *     this.preloadRoute(url);
 *   }
 * }
 * ```
 *
 * @returns A function that preloads the given URL and returns a promise that resolves when
 *     preloading has finished.
 *
 * @developerPreview 22.4
 */
export function injectPreloadRoute(): PreloadRouteFn {
  const runner = inject(RoutePreloadRunner);
  return (url: string | UrlTree, options?: PreloadRouteOptions): Promise<void> =>
    runner.preload(url, options);
}

/** A preload that is currently in progress, shared by all callers requesting the same key. */
interface InFlightPreload {
  promise: Promise<void>;
  abortController: AbortController;
  /** Number of callers that have not (yet) aborted this preload. */
  consumers: number;
}

/**
 * Runs and deduplicates the preloads requested through `injectPreloadRoute`.
 *
 * This is an implementation detail of `injectPreloadRoute` and is tree-shaken away when
 * `injectPreloadRoute` is not used.
 */
@Injectable({providedIn: 'root'})
class RoutePreloadRunner {
  private readonly router = inject(Router);
  private readonly navigationTransitions = inject(NavigationTransitions);
  private readonly injector = inject(EnvironmentInjector);
  private readonly configLoader = inject(RouterConfigLoader);
  private readonly urlSerializer = inject(UrlSerializer);
  private readonly routerConfig = inject(ROUTER_CONFIGURATION, {optional: true});
  private readonly paramsInheritanceStrategy =
    this.routerConfig?.paramsInheritanceStrategy ?? DEFAULT_PARAMS_INHERITANCE_STRATEGY;
  private readonly componentLoadStrategy =
    this.routerConfig?.componentLoadStrategy === 'onMatch' ? 'onMatch' : 'onRecognize';
  private readonly resourcesFeature = inject(ROUTER_RESOURCES_FEATURE, {optional: true});
  private readonly inFlight = new Map<string, InFlightPreload>();

  constructor() {
    inject(DestroyRef).onDestroy(() => {
      for (const entry of this.inFlight.values()) {
        entry.abortController.abort();
      }
      this.inFlight.clear();
    });
  }

  preload(url: string | UrlTree, options?: PreloadRouteOptions): Promise<void> {
    const signal = options?.signal;
    if (signal?.aborted) {
      return Promise.resolve();
    }

    const includeComponents = options?.includeComponents ?? true;
    const includeData = options?.includeData ?? false;
    const skipCanMatch = options?.skipCanMatch ?? false;

    const urlTree = typeof url === 'string' ? this.urlSerializer.parse(url) : url;
    const key = `${this.urlSerializer.serialize(urlTree)}|${includeComponents ? 1 : 0}|${includeData ? 1 : 0}|${skipCanMatch ? 1 : 0}`;

    let entry = this.inFlight.get(key);
    if (entry === undefined) {
      const abortController = new AbortController();
      const newEntry: InFlightPreload = {
        abortController,
        consumers: 0,
        promise: Promise.resolve(),
      };
      newEntry.promise = this.runPreload(
        urlTree,
        includeComponents,
        includeData,
        skipCanMatch,
        abortController.signal,
      ).finally(() => {
        if (this.inFlight.get(key) === newEntry) {
          this.inFlight.delete(key);
        }
      });
      this.inFlight.set(key, newEntry);
      entry = newEntry;
    }

    // The in-flight preload is shared, so it may only be aborted once all callers that are
    // waiting on it have aborted. Callers that did not provide a signal never abort.
    const currentEntry = entry;
    currentEntry.consumers++;
    if (signal) {
      const release = () => {
        if (--currentEntry.consumers === 0) {
          currentEntry.abortController.abort();
        }
      };
      signal.addEventListener('abort', release, {once: true});
      void currentEntry.promise.then(() => signal.removeEventListener('abort', release));
    }

    return currentEntry.promise;
  }

  private async runPreload(
    urlTree: UrlTree,
    includeComponents: boolean,
    includeData: boolean,
    skipCanMatch: boolean,
    abortSignal: AbortSignal,
  ): Promise<void> {
    let currentTree = urlTree;

    for (let redirects = 0; redirects <= MAX_ALLOWED_REDIRECTS; redirects++) {
      if (abortSignal.aborted) {
        return;
      }

      try {
        // Route matching loads lazy `loadChildren` configs, `loadConfig` callbacks, and (when
        // `includeComponents` is `true`) starts `loadComponent` downloads via
        // `componentLoadStrategy`. When `includeData` is `false`, `Route.providers` injectors are
        // not hydrated.
        const {state: targetSnapshot} = await recognize(
          this.injector,
          this.configLoader,
          this.navigationTransitions.rootComponentType,
          this.router.config,
          currentTree,
          this.urlSerializer,
          this.paramsInheritanceStrategy,
          abortSignal,
          includeComponents ? this.componentLoadStrategy : 'deferred',
          {
            // `canLoad` is deprecated and cannot affect which route matches, so preloading
            // always skips it.
            skipCanLoad: true,
            skipCanMatch,
            hydrateInjectors: includeData,
          },
        );
        if (abortSignal.aborted) {
          return;
        }

        const componentsPromise = includeComponents
          ? loadSnapshotComponents(targetSnapshot.root, this.configLoader)
          : undefined;
        const dataPromise = includeData
          ? this.runPreloadData(targetSnapshot, abortSignal)
          : undefined;

        await Promise.all([componentsPromise, dataPromise]);
        return;
      } catch (e: unknown) {
        if (abortSignal.aborted) {
          return;
        }
        // `canMatch` guards and resolvers can redirect. Restart the preload with the new URL.
        if (isRedirectingNavigationCancelingError(e)) {
          currentTree = e.url;
          continue;
        }
        // Preloading is speculative: failures (no match, failing resolver, etc.) must not surface
        // to the caller, but they are worth reporting during development.
        if (typeof ngDevMode === 'undefined' || ngDevMode) {
          console.warn(
            `Unable to preload '${this.urlSerializer.serialize(currentTree)}'. ` +
              `This is not an error: preloading is speculative and this URL was skipped.`,
            e,
          );
        }
        return;
      }
    }

    if (typeof ngDevMode === 'undefined' || ngDevMode) {
      console.warn(
        `Unable to preload '${this.urlSerializer.serialize(urlTree)}': ` +
          `exceeded the maximum number of redirects (${MAX_ALLOWED_REDIRECTS}).`,
      );
    }
  }

  private async runPreloadData(
    targetSnapshot: RouterStateSnapshot,
    parentAbortSignal: AbortSignal,
  ): Promise<void> {
    const {routesWithResolversToRun, reusedLiveRoutes} = this.collectReusedActiveRoutes(
      targetSnapshot._root,
    );

    const attemptAbortController = new AbortController();
    const onParentAbort = () => attemptAbortController.abort();
    parentAbortSignal.addEventListener('abort', onParentAbort, {once: true});

    try {
      const attemptSignal = attemptAbortController.signal;
      const resolvePromise = resolvePreloadData(
        targetSnapshot,
        routesWithResolversToRun,
        this.paramsInheritanceStrategy,
        attemptSignal,
      ).then((completed) => {
        if (!completed) {
          // A resolver completed without emitting (`EMPTY`) or was aborted; abort concurrent
          // resources so any waiting on `ctx.data()` do not stay stuck in loading state.
          attemptAbortController.abort();
        }
      });

      const resourcesPromise = this.resourcesFeature?.preloadResources?.(
        targetSnapshot,
        attemptSignal,
        reusedLiveRoutes,
      );

      try {
        await Promise.all([resolvePromise, resourcesPromise]);
      } catch (e) {
        attemptAbortController.abort();
        await Promise.allSettled([resolvePromise, resourcesPromise]);
        throw e;
      }
    } finally {
      parentAbortSignal.removeEventListener('abort', onParentAbort);
    }
  }

  /**
   * Walks the preloaded snapshot tree alongside the currently active `RouterState` read-only
   * (never calling `RouteReuseStrategy.retrieve()` or mutating active `ActivatedRoute`s) to
   * determine:
   *
   * - `routesWithResolversToRun`: non-reused routes (or reused routes whose
   *   `runGuardsAndResolvers` predicate triggers) that need data resolution. Unchanged reused
   *   routes copy `data` and `_resolvedData` from the active snapshot.
   * - `reusedLiveRoutes`: unchanged reused active routes whose resources should not be re-run;
   *   their live `_resourceContextSignal` is forwarded read-only to newly entering child routes.
   */
  private collectReusedActiveRoutes(futureRoot: TreeNode<ActivatedRouteSnapshot>): {
    routesWithResolversToRun: Set<ActivatedRouteSnapshot>;
    reusedLiveRoutes: Map<ActivatedRouteSnapshot, ActivatedRoute>;
  } {
    const routesWithResolversToRun = new Set<ActivatedRouteSnapshot>();
    const reusedLiveRoutes = new Map<ActivatedRouteSnapshot, ActivatedRoute>();
    const strategy = this.router.routeReuseStrategy;

    const walk = (
      futureNode: TreeNode<ActivatedRouteSnapshot>,
      currResolveNode: TreeNode<ActivatedRoute> | undefined,
      currReuseNode: TreeNode<ActivatedRoute> | undefined,
      parentLiveRouteReused: boolean,
    ) => {
      const future = futureNode.value;
      const currResolveSnapshot = currResolveNode?.value.snapshot;
      let resolverConfigMatched = false;

      if (!future.routeConfig) {
        // Synthetic root route: never has resolvers, always matches the live root.
        resolverConfigMatched = currResolveNode !== undefined;
      } else if (currResolveSnapshot && future.routeConfig === currResolveSnapshot.routeConfig) {
        resolverConfigMatched = true;
        if (
          shouldRunGuardsAndResolvers(
            currResolveSnapshot,
            future,
            future.routeConfig.runGuardsAndResolvers,
          )
        ) {
          routesWithResolversToRun.add(future);
        } else {
          future.data = currResolveSnapshot.data;
          future._resolvedData = currResolveSnapshot._resolvedData;
        }
      } else {
        for (const snapshot of flattenRouteTree(future)) {
          routesWithResolversToRun.add(snapshot);
        }
      }

      let liveRouteReused = false;
      const currReuseRoute = currReuseNode?.value;
      const currReuseSnapshot = currReuseRoute?.snapshot;
      if (
        parentLiveRouteReused &&
        currReuseRoute &&
        currReuseSnapshot &&
        strategy.shouldReuseRoute(future, currReuseSnapshot)
      ) {
        if (!future.routeConfig) {
          liveRouteReused = true;
        } else if (
          !routesWithResolversToRun.has(future) &&
          equalParamsAndUrlSegments(future, currReuseSnapshot) &&
          shallowEqual(future.queryParams, currReuseSnapshot.queryParams) &&
          future.fragment === currReuseSnapshot.fragment
        ) {
          reusedLiveRoutes.set(future, currReuseRoute);
          liveRouteReused = true;
        }
      }

      if (!resolverConfigMatched && !liveRouteReused) {
        return;
      }

      const currResolveChildren = resolverConfigMatched
        ? nodeChildrenAsMap(currResolveNode ?? null)
        : null;
      for (const child of futureNode.children) {
        const nextResolveNode = currResolveChildren?.[child.value.outlet];
        const nextReuseNode =
          liveRouteReused && currReuseNode
            ? currReuseNode.children.find(
                (c) => c.value.snapshot && strategy.shouldReuseRoute(child.value, c.value.snapshot),
              )
            : undefined;
        walk(child, nextResolveNode, nextReuseNode, liveRouteReused);
      }
    };

    const liveRoot = this.router.routerState._root;
    walk(futureRoot, liveRoot, liveRoot, true);
    return {routesWithResolversToRun, reusedLiveRoutes};
  }
}
