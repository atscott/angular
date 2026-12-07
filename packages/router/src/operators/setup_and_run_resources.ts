/**
 * @license
 * Copyright Google LLC All Rights Reserved.
 *
 * Use of this source code is governed by an MIT-style license that can be
 * found in the LICENSE file at https://angular.dev/license
 */
import {
  computed,
  createEnvironmentInjector,
  DestroyRef,
  effect,
  EffectRef,
  EnvironmentInjector,
  ɵisInParamsFunction as isInParamsFunction,
  Resource,
  resourceFromSnapshots,
  ResourceParamsStatus,
  ResourceSnapshot,
  runInInjectionContext,
  ɵRuntimeError as RuntimeError,
  signal,
  WritableSignal,
} from '@angular/core';
import {OperatorFunction, pipe} from 'rxjs';
import {RuntimeErrorCode} from '../errors';
import {ResourceContext, ResourceResult, Route} from '../models';
import {NavigationTransition} from '../navigation_transition';
import {
  BLOCKING_SYMBOL,
  InternalRouterResource,
  routerResource,
  SOURCE_RESOURCE_SYMBOL,
} from '../router_resource';
import {
  ActivatedRoute,
  ActivatedRouteSnapshot,
  initializeActivatedRoute,
  ParamsInheritanceStrategy,
} from '../router_state';
import {TreeNode} from '../utils/tree';
import {switchTap} from './switch_tap';

const EMPTY_RESOLVE_SIGNAL = signal<Record<string, Resource<unknown>>>({}).asReadonly();

function shouldInheritResolve(
  route: ActivatedRouteSnapshot,
  parent: ActivatedRouteSnapshot | null,
  paramsInheritanceStrategy: ParamsInheritanceStrategy,
): boolean {
  if (parent === null) {
    return false;
  }
  return (
    paramsInheritanceStrategy === 'always' ||
    route.routeConfig?.path === '' ||
    (!parent.component && !parent.routeConfig?.loadComponent)
  );
}

/**
 * Initializes per-key read-only `Resource` handles for `route._futureSnapshot._resolve` and
 * wires `route._resolveContextSignal` top-down respecting `paramsInheritanceStrategy`.
 */
function initializeRouteResolve(
  route: ActivatedRoute,
  parentRoute: ActivatedRoute | null,
  routesWithResolversToRun: Set<ActivatedRouteSnapshot> | undefined,
  paramsInheritanceStrategy: ParamsInheritanceStrategy,
  resolveSignals: Map<
    ActivatedRouteSnapshot,
    Map<string, WritableSignal<ResourceSnapshot<unknown>>>
  >,
  resolveRollbacks: Map<ActivatedRoute, Map<string, ResourceSnapshot<unknown>>>,
): void {
  const snapshot = route._futureSnapshot;
  const parentResolveSignal =
    parentRoute &&
    shouldInheritResolve(snapshot, parentRoute._futureSnapshot, paramsInheritanceStrategy)
      ? parentRoute._resolveContextSignal
      : undefined;

  const ownKeys = Object.keys(snapshot._resolve);
  if (ownKeys.length === 0) {
    route._resolveContextSignal = parentResolveSignal;
    return;
  }

  const ownSignals = (route._ownResolveSignals ??= new Map());
  const ownResources = (route._ownResolveResources ??= {});
  const willResolve = routesWithResolversToRun?.has(snapshot) ?? false;
  let rollbackMap: Map<string, ResourceSnapshot<unknown>> | undefined;

  for (const key of ownKeys) {
    let sig = ownSignals.get(key);
    if (!sig) {
      const initialSnapshot: ResourceSnapshot<unknown> = willResolve
        ? {status: 'loading', value: undefined}
        : {status: 'resolved', value: snapshot._resolvedData?.[key]};
      sig = signal<ResourceSnapshot<unknown>>(initialSnapshot);
      ownSignals.set(key, sig);
      ownResources[key] = resourceFromSnapshots(sig);
    } else if (willResolve) {
      (rollbackMap ??= new Map()).set(key, sig());
      sig.set({status: 'loading', value: undefined});
    } else {
      const resolvedValue = snapshot._resolvedData?.[key];
      const curr = sig();
      if (curr.status !== 'resolved' || curr.value !== resolvedValue) {
        (rollbackMap ??= new Map()).set(key, curr);
        sig.set({status: 'resolved', value: resolvedValue});
      }
    }
  }

  if (rollbackMap) {
    resolveRollbacks.set(route, rollbackMap);
  }
  if (willResolve) {
    resolveSignals.set(snapshot, ownSignals);
  }
  route._resolveContextSignal ??= computed(() => ({
    ...parentResolveSignal?.(),
    ...ownResources,
  }));
}

/**
 * Synchronously initializes `ActivatedRoute` signals, ancestor resource context signals, and
 * per-key resolver `Resource` handles before `resolveData` and `setupAndRunResources` execute.
 */
export function prepareRouteResources(
  transition: NavigationTransition,
  paramsInheritanceStrategy: ParamsInheritanceStrategy,
  resolversAlreadyRan = false,
): void {
  const {targetRouterState} = transition;
  if (!targetRouterState) {
    return;
  }

  const routesWithResolversToRun = resolversAlreadyRan
    ? undefined
    : new Set(transition.guards.canActivateChecks.map((check) => check.route));
  const resolveSignals = new Map<
    ActivatedRouteSnapshot,
    Map<string, WritableSignal<ResourceSnapshot<unknown>>>
  >();
  const resolveRollbacks = new Map<ActivatedRoute, Map<string, ResourceSnapshot<unknown>>>();

  const traverse = (stateNode: TreeNode<ActivatedRoute>, parentRoute: ActivatedRoute | null) => {
    const route = stateNode.value;
    if (route) {
      initializeActivatedRoute(route);
      if (
        route.routeConfig?.resources !== undefined ||
        parentRoute?._resourceContextSignal !== undefined
      ) {
        initializeRouteResources(route, parentRoute);
      }
      initializeRouteResolve(
        route,
        parentRoute,
        routesWithResolversToRun,
        paramsInheritanceStrategy,
        resolveSignals,
        resolveRollbacks,
      );
    }

    for (const childState of stateNode.children) {
      traverse(childState, route ?? parentRoute);
    }
  };

  traverse(targetRouterState._root, null);
  if (!resolversAlreadyRan) {
    transition.resolveSignals = resolveSignals;
  }
  transition.resolveRollbacks = resolveRollbacks;
}

/**
 * Initializes `_resourceContextSignal` (backing `ctx.resources` for descendants) on a route.
 *
 * Runs in a synchronous top-down pre-pass before any `resources` functions execute so that
 * descendants always have a signal to read even while an ancestor's async `resources` function
 * is still pending.
 */
function initializeRouteResources(route: ActivatedRoute, parentRoute: ActivatedRoute | null): void {
  if (route._resourceContextSignal !== undefined) {
    return;
  }
  // Note: Inherited resources are bound to the parent `ActivatedRoute` at activation time.
  // If a custom `RouteReuseStrategy` detaches a child route while an ancestor route with
  // `resources` is deactivated, the ancestor's `_localInjector` (and its resources) will be
  // destroyed on deactivation, which is not supported when reattaching the child under a new parent.
  const parentContextSignal = parentRoute?._resourceContextSignal;
  if (!route.routeConfig?.resources) {
    route._resourceContextSignal = parentContextSignal;
    return;
  }
  const ownRawResources = signal<ResourceResult | undefined>(undefined);
  route._ownRawResourcesSignal = ownRawResources;
  route._resourceContextSignal = computed(() => {
    const parentResources = parentContextSignal?.();
    const ownResources = ownRawResources();
    if (ownResources === undefined) {
      if (isInParamsFunction()) {
        // Throw LOADING while this route's async `resources` setup is still in flight so
        // descendant resources reading `ctx.resources()` inside `params` stay in loading state.
        throw ResourceParamsStatus.LOADING;
      }

      throw new RuntimeError(
        RuntimeErrorCode.CANNOT_READ_RESOURCES_SYNCHRONOUSLY,
        ngDevMode &&
          `Router resources should be accessed inside a resource's 'params' ` +
            `(e.g. 'resource({ params: ({chain}) => chain(ctx.resources()["name"]) })').`,
      );
    }
    return {
      ...parentResources,
      ...ownResources,
    };
  });
}

export function setupAndRunResources(
  abortSignal: AbortSignal,
): OperatorFunction<NavigationTransition, NavigationTransition> {
  return pipe(
    switchTap(async ({newlyCreatedRoutes, targetRouterState}) => {
      if (!newlyCreatedRoutes || !targetRouterState || abortSignal.aborted) {
        return;
      }

      const resourceSetupPromises: Array<Promise<void>> = [];
      const blockingResourcePromises: Array<Promise<void>> = [];

      const traverse = (
        stateNode: TreeNode<ActivatedRoute>,
        parentRoute: ActivatedRoute | null,
      ) => {
        const route = stateNode.value;
        if (route) {
          initializeActivatedRoute(route);
          if (
            route.routeConfig?.resources !== undefined ||
            parentRoute?._resourceContextSignal !== undefined
          ) {
            initializeRouteResources(route, parentRoute);
          }
          processRoute(route, parentRoute, newlyCreatedRoutes, resourceSetupPromises, abortSignal);
        }

        for (const childState of stateNode.children) {
          traverse(childState, route ?? parentRoute);
        }
      };

      traverse(targetRouterState._root, null);

      await Promise.all(resourceSetupPromises);
      finalizeResources(targetRouterState._root, null, blockingResourcePromises, abortSignal);
      await Promise.all(blockingResourcePromises);
    }),
  );
}

/**
 * Populates `route.resources` and `route._futureSnapshot.resources` top-down once all
 * `resources` functions have completed, and registers blocking resource promises.
 */
function finalizeResources(
  stateNode: TreeNode<ActivatedRoute>,
  parentRoute: ActivatedRoute | null,
  blockingResourcePromises: Array<Promise<void>>,
  abortSignal: AbortSignal,
): void {
  const route = stateNode.value;
  if (route && route._resourceContextSignal) {
    route.resources ??= {
      ...parentRoute?.resources,
      ...route._ownResources,
    };
    route._futureSnapshot.resources = route.resources;
    if (route._ownResources) {
      setupBlocking(route, route._ownResources, blockingResourcePromises, abortSignal);
    }
  }
  for (const childState of stateNode.children) {
    finalizeResources(childState, route ?? parentRoute, blockingResourcePromises, abortSignal);
  }
}

function processRoute(
  route: ActivatedRoute,
  parentRoute: ActivatedRoute | null,
  newlyCreatedRoutes: Set<ActivatedRoute>,
  resourceSetupPromises: Array<Promise<void>>,
  abortSignal: AbortSignal,
) {
  const resources = route.routeConfig?.resources;
  if (!resources) {
    return;
  }

  if (newlyCreatedRoutes.has(route)) {
    // This route is new. We need to run its resources function once.
    resourceSetupPromises.push(setupNewRouterResources(route, parentRoute, resources, abortSignal));
  } else {
    updateExistingResources(route);
  }
}

async function setupNewRouterResources(
  route: ActivatedRoute,
  parentRoute: ActivatedRoute | null,
  resourcesFn: NonNullable<Route['resources']>,
  abortSignal: AbortSignal,
) {
  const parentInjector = route._futureSnapshot._environmentInjector;

  let childInjector = route._localInjector;
  if (!childInjector) {
    childInjector = createEnvironmentInjector([], parentInjector);
    route._localInjector = childInjector; // Attach to route for cleanup
  }

  const context: ResourceContext = {
    params: route.paramsSignal,
    queryParams: route.queryParamsSignal,
    fragment: route.fragmentSignal,
    data: route._staticDataSignal,
    resolve: route._resolveContextSignal ?? EMPTY_RESOLVE_SIGNAL,
    resources: parentRoute?._resourceContextSignal ?? signal<ResourceResult>({}).asReadonly(),
  };

  const resourceResultRaw = runInInjectionContext(childInjector, () => resourcesFn(context));
  const resourceResult =
    resourceResultRaw instanceof Promise ? await resourceResultRaw : resourceResultRaw;
  if (abortSignal.aborted) return;
  if (!resourceResult) {
    route._ownRawResourcesSignal?.set({});
    return;
  }

  const wrappedResult: ResourceResult = {};
  runInInjectionContext(childInjector, () => {
    for (const [key, res] of Object.entries(resourceResult)) {
      if (
        (typeof ngDevMode === 'undefined' || ngDevMode) &&
        (!res ||
          typeof res !== 'object' ||
          typeof (res as Partial<Resource<unknown>>).snapshot !== 'function')
      ) {
        throw new Error(
          `Invalid resource returned for key "${key}". Expected a Resource, but got ${res === null ? 'null' : typeof res}.`,
        );
      }
      wrappedResult[key] = routerResource(res);
    }
  });

  // `_ownResources` holds the `routerResource()` wrappers (which freeze state during navigation
  // for UI consumers on `ActivatedRoute.resources`), while `_ownRawResourcesSignal` exposes the
  // raw unfrozen resources to descendants via `ctx.resources()` so chained resources can resolve.
  route._ownResources = wrappedResult;
  route._ownRawResourcesSignal?.set(resourceResult);
}

function updateExistingResources(route: ActivatedRoute) {
  // This route is reused. If a resource previously failed and the route is reused identically,
  // the parameter signals won't change, meaning the internal effect won't automatically refetch.
  // We must manually trigger a reload to ensure the new navigation attempts a retry.
  const ownResources = route._ownResources;
  if (!ownResources) {
    return;
  }

  for (const r of Object.values(ownResources)) {
    const underlyingRes = (r as InternalRouterResource)[SOURCE_RESOURCE_SYMBOL];
    if (underlyingRes.status() === 'error') {
      (underlyingRes as Partial<InternalRouterResource>).reload?.();
    }
  }
}

function setupBlocking(
  route: ActivatedRoute,
  resourceResult: ResourceResult,
  blockingResourcePromises: Array<Promise<void>>,
  abortSignal: AbortSignal,
) {
  if (abortSignal.aborted) return;
  const childInjector = route._localInjector;
  if (!childInjector || !resourceResult) return;

  for (const res of Object.values(resourceResult)) {
    const internalRes = res as InternalRouterResource;
    if (internalRes[BLOCKING_SYMBOL] !== false) {
      blockingResourcePromises.push(waitForResource(internalRes, childInjector, abortSignal));
    }
  }
}

function waitForResource(
  resource: InternalRouterResource,
  injector: EnvironmentInjector,
  abortSignal: AbortSignal,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const underlyingRes = resource[SOURCE_RESOURCE_SYMBOL];
    let isDestroyed = false;
    let blockingEffect: EffectRef | undefined;
    let unregisterDestroy: (() => void) | undefined;

    const cleanup = () => {
      isDestroyed = true;
      blockingEffect?.destroy();
      unregisterDestroy?.();
      abortSignal.removeEventListener('abort', onDone);
    };

    const onDone = () => {
      cleanup();
      resolve();
    };

    abortSignal.addEventListener('abort', onDone, {once: true});
    unregisterDestroy = injector.get(DestroyRef).onDestroy(onDone);

    blockingEffect = effect(
      () => {
        if (isDestroyed) return;
        const status = underlyingRes.status();
        if (status === 'error') {
          cleanup();
          reject(underlyingRes.error());
        } else if (!underlyingRes.isLoading()) {
          cleanup();
          resolve();
        }
      },
      {injector, manualCleanup: true},
    );
  });
}
