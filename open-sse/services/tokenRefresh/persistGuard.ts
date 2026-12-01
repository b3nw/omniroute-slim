import { casGuardShouldSkipPersist, isCasGuardSuperseded } from "./casGuard.ts";
import {
  isConnectionCredentialGenerationCurrent,
  runSerializedConnectionWrite,
} from "./credentialLock.ts";
import { markSupersededRefreshResult, type RefreshLogger } from "./shared.ts";

type RefreshPersistFn = (result: Record<string, unknown>) => Promise<void>;
type RefreshResultLike = (Record<string, unknown> & { accessToken?: unknown }) | null | undefined;

export async function persistLayer1RefreshResult<T extends RefreshResultLike>(params: {
  provider: string;
  connectionId: string;
  startGen: number;
  result: T;
  effectiveOnPersist?: RefreshPersistFn;
  log?: RefreshLogger;
}): Promise<T> {
  const { provider, connectionId, startGen, result, effectiveOnPersist, log } = params;
  let superseded = false;

  if (result?.accessToken && effectiveOnPersist) {
    await runSerializedConnectionWrite(connectionId, async () => {
      if (!isConnectionCredentialGenerationCurrent(connectionId, startGen)) {
        log?.warn?.(
          "TOKEN_REFRESH",
          `Skipping persist for ${provider}/${connectionId}: credentials were replaced concurrently`
        );
        superseded = true;
        return;
      }
      if (await casGuardShouldSkipPersist(log)) {
        superseded = true;
        return;
      }
      try {
        await effectiveOnPersist(result);
      } catch (persistErr) {
        const { sanitizeErrorMessage } = await import("../../utils/error.ts");
        log?.error?.(
          "TOKEN_REFRESH",
          `onPersist callback failed for ${provider}/${connectionId}: ${sanitizeErrorMessage(persistErr instanceof Error ? persistErr : new Error(String(persistErr)))}`
        );
        throw persistErr;
      }
    });
  } else if (
    result &&
    typeof result === "object" &&
    (!isConnectionCredentialGenerationCurrent(connectionId, startGen) ||
      (result.accessToken && (await isCasGuardSuperseded())))
  ) {
    superseded = true;
  }

  return superseded && result && typeof result === "object"
    ? markSupersededRefreshResult(result)
    : result;
}

export async function persistLayer2RefreshResult<T extends RefreshResultLike>(params: {
  provider: string;
  result: T;
  effectiveOnPersist?: RefreshPersistFn;
  log?: RefreshLogger;
}): Promise<T> {
  const { provider, result, effectiveOnPersist, log } = params;

  if (result?.accessToken && effectiveOnPersist) {
    if (await casGuardShouldSkipPersist(log)) {
      return markSupersededRefreshResult(result);
    }
    try {
      await effectiveOnPersist(result);
    } catch (persistErr) {
      const { sanitizeErrorMessage } = await import("../../utils/error.ts");
      log?.error?.(
        "TOKEN_REFRESH",
        `Layer 2 onPersist callback failed for ${provider}: ${sanitizeErrorMessage(persistErr instanceof Error ? persistErr : new Error(String(persistErr)))}`
      );
      throw persistErr;
    }
  } else if (result?.accessToken && !effectiveOnPersist) {
    if (await isCasGuardSuperseded()) {
      return markSupersededRefreshResult(result);
    }
    log?.warn?.(
      "TOKEN_REFRESH",
      `Layer 2 refresh succeeded for ${provider} without onPersist — DB row will not be updated with rotated token. Callers should pass connectionId for Layer 1 atomicity.`
    );
  }

  return result;
}
