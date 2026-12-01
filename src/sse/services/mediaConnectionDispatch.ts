import { sanitizeErrorMessage } from "@omniroute/open-sse/utils/error.ts";
import { runWithProxyContext } from "@omniroute/open-sse/utils/proxyFetch.ts";
import { resolveProxyForConnection } from "@/lib/db/settings";

import { checkAndRefreshToken } from "./tokenRefresh";
import * as log from "../utils/logger";

interface MediaConnectionDispatchOptions<C, T> {
  provider: string;
  credentials: C;
  /** Starts the job with the (possibly refreshed) credentials. Called at most once. */
  run: (credentials: C) => Promise<T>;
  /** Builds the route's failure value when nothing could be dispatched. */
  fail: (status: number, message: string) => T;
}

/**
 * Runs one media job on its connection's request lifecycle, as image generation does: the
 * connection's proxy is resolved first, and both the request-time token refresh (serialized
 * per connection by checkAndRefreshToken) and the job itself run inside that proxy context.
 *
 * A refresh that fails ends the request before anything is uploaded or submitted. The job is
 * never retried here, so a job the provider has accepted (and billed) is never sent twice.
 */
export async function dispatchMediaOnConnection<C, T>({
  provider,
  credentials,
  run,
  fail,
}: MediaConnectionDispatchOptions<C, T>): Promise<T> {
  const rawConnectionId = (credentials as { connectionId?: unknown } | null)?.connectionId;
  const connectionId = typeof rawConnectionId === "string" ? rawConnectionId : null;
  let proxyInfo = null;
  if (connectionId) {
    try {
      proxyInfo = await resolveProxyForConnection(connectionId);
    } catch {
      log.debug("PROXY", `Failed to resolve proxy for media provider: ${provider}`);
    }
  }

  const refreshAndRun = async (): Promise<T> => {
    let current = credentials;
    try {
      current = await checkAndRefreshToken(provider, credentials);
    } catch (error) {
      const message = sanitizeErrorMessage(error instanceof Error ? error.message : error);
      log.warn("MEDIA", "Credential refresh failed before dispatch", {
        provider,
        connectionId,
        error: message,
      });
      return fail(401, `[${provider}] Credential refresh failed: ${message}`);
    }
    return run(current);
  };

  try {
    return await runWithProxyContext(proxyInfo?.proxy || null, refreshAndRun);
  } catch (error) {
    const status = Number((error as { statusCode?: unknown })?.statusCode) || 502;
    const message = sanitizeErrorMessage(error instanceof Error ? error.message : error);
    return fail(status, message || `[${provider}] Request failed`);
  }
}
