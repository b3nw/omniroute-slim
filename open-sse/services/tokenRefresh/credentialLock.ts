// Per-connection monotonic credential generation + local DB write serialization queue —
// extracted from open-sse/services/tokenRefresh.ts.
//
// Reauthorization increments the generation, evicts any superseded in-flight refresh from
// connectionRefreshMutex, and invalidates cached rotations for that connection so an
// in-flight refresh can never overwrite freshly authorized credentials or poison the cache.
import { invalidateConnectionRotations } from "./rotationMap.ts";

const connectionCredentialGeneration = new Map<string, number>();
const connectionWriteQueue = new Map<string, Promise<void>>();
let defaultEvictRefreshMutex: ((connectionId: string) => void) | null = null;

export function registerRefreshMutexEvictor(evictor: (connectionId: string) => void): void {
  defaultEvictRefreshMutex = evictor;
}

export function runSerializedConnectionWrite<T>(
  connectionId: string,
  fn: () => Promise<T>
): Promise<T> {
  const prior = connectionWriteQueue.get(connectionId) ?? Promise.resolve();
  const result = prior.then(fn, fn);
  let marker: Promise<void> | undefined;
  const cleanup = () => {
    if (connectionWriteQueue.get(connectionId) === marker) {
      connectionWriteQueue.delete(connectionId);
    }
  };
  marker = result.then(cleanup, cleanup);
  connectionWriteQueue.set(connectionId, marker);
  return result;
}

export function awaitConnectionCredentialWrites(connectionId: string): Promise<void> | undefined {
  if (!connectionWriteQueue.has(connectionId)) return undefined;
  return (async () => {
    while (connectionWriteQueue.has(connectionId)) {
      await connectionWriteQueue.get(connectionId);
    }
  })();
}

export function getConnectionCredentialGeneration(connectionId: string): number {
  return connectionCredentialGeneration.get(connectionId) ?? 0;
}

export function isConnectionCredentialGenerationCurrent(
  connectionId: string,
  expectedGen: number
): boolean {
  return (connectionCredentialGeneration.get(connectionId) ?? 0) === expectedGen;
}

export function runWithConnectionCredentialWrite<T>(
  connectionId: string,
  fn: () => Promise<T>,
  onEvictRefreshMutex?: (connectionId: string) => void
): Promise<T> {
  if (!connectionId) return fn();
  return runSerializedConnectionWrite(connectionId, async () => {
    const value = await fn();
    connectionCredentialGeneration.set(
      connectionId,
      (connectionCredentialGeneration.get(connectionId) ?? 0) + 1
    );
    (onEvictRefreshMutex ?? defaultEvictRefreshMutex)?.(connectionId);
    invalidateConnectionRotations(connectionId);
    return value;
  });
}
