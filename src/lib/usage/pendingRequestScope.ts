import {
  finalizePendingRequest,
  finalizePendingRequestById,
  updatePendingRequest,
  updatePendingRequestById,
  type PendingRequestMetadata,
} from "./usageHistory";

export type PendingRequestScope = {
  id: string | null | undefined;
  model: string;
  provider: string;
  connectionId: string | null;
};

// #51: a supplied id is authoritative. Once its slot is gone (finalized, swept, or evicted by
// the pendingById cap) the call is a no-op — the FIFO fallback would otherwise update or
// finalize a different in-flight request on the same connection + model.

export function updatePendingScope(scope: PendingRequestScope, metadata: PendingRequestMetadata) {
  if (scope.id) {
    updatePendingRequestById(scope.id, metadata);
    return;
  }
  updatePendingRequest(scope.model, scope.provider, scope.connectionId, metadata);
}

export function finalizePendingScope(scope: PendingRequestScope, metadata: PendingRequestMetadata) {
  if (scope.id) {
    finalizePendingRequestById(scope.id, metadata);
    return;
  }
  finalizePendingRequest(scope.model, scope.provider, scope.connectionId, metadata);
}
