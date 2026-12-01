import {
  getSyncedAvailableModels,
  getAllSyncedAvailableModels,
  type SyncedAvailableModel,
} from "@/lib/db/models";
import { isAuthenticated } from "@/shared/utils/apiAuth";
import { getProviderStorageKeysRequestedFirst } from "@/shared/utils/providerStorageKeys";

/**
 * GET /api/synced-available-models?provider=<id>
 * List synced available models for a provider (or all providers).
 */
export async function GET(request: Request) {
  try {
    if (!(await isAuthenticated(request))) {
      return Response.json(
        { error: { message: "Authentication required", type: "invalid_api_key" } },
        { status: 401 }
      );
    }

    const { searchParams } = new URL(request.url);
    const provider = searchParams.get("provider");

    if (provider) {
      const byId = new Map<string, SyncedAvailableModel>();
      for (const key of getProviderStorageKeysRequestedFirst(provider)) {
        for (const model of await getSyncedAvailableModels(key)) {
          if (model.id && !byId.has(model.id)) byId.set(model.id, model);
        }
      }
      return Response.json({ models: [...byId.values()] });
    }

    const allModels = await getAllSyncedAvailableModels();
    return Response.json(allModels);
  } catch {
    return Response.json(
      { error: { message: "Failed to fetch synced available models", type: "server_error" } },
      { status: 500 }
    );
  }
}
