"use client";

import { useCallback, useMemo } from "react";
import type { ConnectionRowConnection } from "../components/connectionRowTypes";
import { useProviderQuota } from "./useProviderQuota";

/**
 * Provider-detail wiring for the explicit Codex quota query (#16161): returns the
 * ConnectionsListPanel props so ProviderDetailPageClient only takes one call. After a
 * Codex query the connection list is re-read; the row projection stays server-owned.
 */
export function useConnectionQuotaRefresh(
  providerId: string,
  connections: ConnectionRowConnection[],
  fetchConnections: () => Promise<boolean>
) {
  const connectionIds = useMemo(
    () => connections.map((connection) => connection.id).filter((id): id is string => !!id),
    [connections]
  );
  const { refreshingIds, refreshStates, refreshConnection } = useProviderQuota({
    providerId,
    connectionIds,
    refreshConnections: providerId === "codex" ? fetchConnections : undefined,
  });
  const handleRefreshQuota = useCallback(
    (connectionId: string) => {
      void refreshConnection(connectionId);
    },
    [refreshConnection]
  );
  return {
    quotaRefreshingIds: refreshingIds,
    quotaRefreshStates: refreshStates,
    handleRefreshQuota,
  };
}
