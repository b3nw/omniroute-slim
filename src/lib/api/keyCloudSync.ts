import { isCloudEnabled } from "@/lib/db/settings";
import { getConsistentMachineId } from "@/shared/utils/machineId";
import { syncToCloud, type SyncToCloudOptions } from "@/lib/cloudSync";
import * as log from "@/sse/utils/logger";

/** Best-effort background side effect, never part of the create/import HTTP contract. */
export async function syncKeysToCloudIfEnabled(options?: SyncToCloudOptions) {
  try {
    if (!(await isCloudEnabled())) return;
    await syncToCloud(await getConsistentMachineId(), null, options);
  } catch (error) {
    log.error("keys", "Error syncing keys to cloud", error);
  }
}
