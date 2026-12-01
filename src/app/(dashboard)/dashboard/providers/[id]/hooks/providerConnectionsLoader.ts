import type { ConnectionRowConnection } from "../components/connectionRowTypes";
import {
  connectionBelongsToProviderPage,
  getProviderConnectionsRequestUrl,
} from "../../providerPageUtils";

// The network/parse/retry/coordination concerns live outside useProviderConnections so its
// fetchConnections callback only sets state after the await, bounds stalled reloads, and
// distinguishes same-scope supersession from scope invalidation or reload failure.

export const CONNECTIONS_LOAD_TIMEOUT_MS = 15000;

export interface ProviderConnectionsFetchResult {
  connections: ConnectionRowConnection[] | null;
  node: any;
  nodeResolved: boolean;
}

export interface LoadProviderConnectionsOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface ConnectionsLoadCoordinator {
  run: (
    providerId: string,
    isCompatible: boolean,
    onCommit: (result: ProviderConnectionsFetchResult) => void,
    onSettled: () => void
  ) => Promise<boolean>;
  invalidate: () => void;
}

function createAbortError(): Error {
  return new DOMException("The operation was aborted.", "AbortError");
}

function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(createAbortError());
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(createAbortError());
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      }
    );
  });
}

function sleepWithSignal(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(createAbortError());
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(createAbortError());
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

async function parseJsonSafely(res: Response, signal: AbortSignal): Promise<any | null> {
  if (!res.ok) return null;
  try {
    return await raceWithAbort(res.json(), signal);
  } catch {
    return null;
  }
}

function findProviderNode(nodesData: any, providerId: string) {
  return (nodesData?.nodes || []).find((entry: any) => entry.id === providerId) || null;
}

/** Newly created compatible nodes can be briefly unavailable on one worker. */
async function retryCompatibleNode(providerId: string, signal: AbortSignal) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await sleepWithSignal(150, signal);
    const retryRes = await raceWithAbort(
      fetch("/api/provider-nodes", { cache: "no-store", signal }),
      signal
    );
    if (!retryRes.ok) continue;
    const retryData = await parseJsonSafely(retryRes, signal);
    if (!retryData) continue;
    const node = findProviderNode(retryData, providerId);
    if (node) return node;
  }
  return null;
}

export async function loadProviderConnectionsData(
  providerId: string,
  isCompatible: boolean,
  options: LoadProviderConnectionsOptions = {}
): Promise<ProviderConnectionsFetchResult | null> {
  const { signal, timeoutMs = CONNECTIONS_LOAD_TIMEOUT_MS } = options;
  if (signal?.aborted) return null;

  const deadline = new AbortController();
  const abort = () => deadline.abort();
  signal?.addEventListener("abort", abort, { once: true });
  const timeout = setTimeout(abort, timeoutMs);

  try {
    const connectionsUrl = getProviderConnectionsRequestUrl(providerId);
    const [connectionsSettled, nodesSettled] = await Promise.allSettled([
      (async () => {
        const connectionsRes = await raceWithAbort(
          fetch(connectionsUrl, { cache: "no-store", signal: deadline.signal }),
          deadline.signal
        );
        const connectionsData = await parseJsonSafely(connectionsRes, deadline.signal);
        if (
          !connectionsData ||
          typeof connectionsData !== "object" ||
          Array.isArray(connectionsData)
        )
          return null;
        return (connectionsData.connections || []).filter((c: any) =>
          connectionBelongsToProviderPage(c.provider, providerId)
        );
      })(),
      (async () => {
        const nodesRes = await raceWithAbort(
          fetch("/api/provider-nodes", { cache: "no-store", signal: deadline.signal }),
          deadline.signal
        );
        const nodesData = await parseJsonSafely(nodesRes, deadline.signal);
        if (!nodesData || typeof nodesData !== "object" || Array.isArray(nodesData)) {
          return { node: null, nodeResolved: false };
        }
        let node = findProviderNode(nodesData, providerId);
        if (!node && isCompatible) {
          try {
            node = await retryCompatibleNode(providerId, deadline.signal);
          } catch {
            return { node: null, nodeResolved: false };
          }
        }
        return { node, nodeResolved: true };
      })(),
    ]);

    const connections = connectionsSettled.status === "fulfilled" ? connectionsSettled.value : null;
    if (connectionsSettled.status === "rejected" && !deadline.signal.aborted) {
      console.log("Error fetching connections:", connectionsSettled.reason);
    }

    const nodeResult =
      nodesSettled.status === "fulfilled"
        ? nodesSettled.value
        : { node: null, nodeResolved: false };

    return {
      connections,
      node: nodeResult.node,
      nodeResolved: nodeResult.nodeResolved,
    };
  } catch (error) {
    if (!deadline.signal.aborted) console.log("Error fetching connections:", error);
    return null;
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener("abort", abort);
  }
}

export function createConnectionsLoadCoordinator(
  timeoutMs = CONNECTIONS_LOAD_TIMEOUT_MS
): ConnectionsLoadCoordinator {
  let scopeId = 0;
  let generation = 0;
  let activeScope: {
    id: number;
    latestPromise: Promise<boolean>;
    controllers: Set<AbortController>;
  } | null = null;

  const invalidate = () => {
    scopeId += 1;
    generation += 1;
    if (activeScope) {
      for (const controller of activeScope.controllers) controller.abort();
      activeScope = null;
    }
  };

  const run = (
    providerId: string,
    isCompatible: boolean,
    onCommit: (result: ProviderConnectionsFetchResult) => void,
    onSettled: () => void
  ): Promise<boolean> => {
    const myScopeId = scopeId;
    const myGeneration = ++generation;
    const controller = new AbortController();
    if (!activeScope || activeScope.id !== myScopeId) {
      activeScope = {
        id: myScopeId,
        latestPromise: Promise.resolve(false),
        controllers: new Set(),
      };
    }
    const scope = activeScope;
    const previousControllers = Array.from(scope.controllers);
    scope.controllers.add(controller);

    const promise: Promise<boolean> = (async () => {
      try {
        const result = await loadProviderConnectionsData(providerId, isCompatible, {
          signal: controller.signal,
          timeoutMs,
        });
        if (myScopeId !== scopeId) return false;
        if (myGeneration !== generation) {
          const nextPromise = scope.latestPromise;
          if (nextPromise === promise) return false;
          const ok = await nextPromise;
          return myScopeId === scopeId ? ok : false;
        }
        if (result) onCommit(result);
        onSettled();
        return result?.connections !== null && result?.connections !== undefined;
      } finally {
        scope.controllers.delete(controller);
      }
    })();

    scope.latestPromise = promise;
    for (const prev of previousControllers) prev.abort();
    return promise;
  };

  return { run, invalidate };
}
