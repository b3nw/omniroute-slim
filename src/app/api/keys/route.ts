import { NextResponse } from "next/server";
import {
  getApiKeys,
  getApiKeysCount,
  createApiKey,
  updateApiKeyPermissions,
} from "@/lib/db/apiKeys";
import { getApiKeySelfServiceSettings } from "@/lib/db/apiKeySelfServiceSettings";
import { isCloudEnabled } from "@/lib/db/settings";
import { getConsistentMachineId } from "@/shared/utils/machineId";
import { syncKeysToCloudIfEnabled } from "@/lib/api/keyCloudSync";
import { createKeySchema } from "@/shared/validation/schemas";
import { isValidationFailure, validateBody } from "@/shared/validation/helpers";
import { isApiKeyRevealEnabled, maskStoredApiKey } from "@/lib/apiKeyExposure";
import { parseNullablePositiveNumber } from "@/lib/db/apiKeyUsageLimitFields";
import { requireManagementAuth } from "@/lib/api/requireManagementAuth";
import { normalizeSelfServiceScopesForCreate } from "@/shared/constants/selfServiceScopes";
import * as log from "@/sse/utils/logger";

function parsePagination(request: Request) {
  const url = new URL(request.url);
  const limitValue = url.searchParams.get("limit");
  const offsetValue = url.searchParams.get("offset");

  const parsedLimit = limitValue ? Number.parseInt(limitValue, 10) : undefined;
  const parsedOffset = offsetValue ? Number.parseInt(offsetValue, 10) : 0;

  const limit =
    Number.isInteger(parsedLimit) && parsedLimit && parsedLimit > 0 ? parsedLimit : null;
  const offset = Number.isInteger(parsedOffset) && parsedOffset > 0 ? parsedOffset : 0;

  return { limit, offset };
}

// GET /api/keys - List API keys
export async function GET(request: Request) {
  const authError = await requireManagementAuth(request);
  if (authError) return authError;

  try {
    const { limit, offset } = parsePagination(request);
    const dbLimit = limit ?? undefined;
    const total = getApiKeysCount();
    const keys = await getApiKeys(dbLimit, offset);
    const maskedKeys = keys.map((k) => ({
      ...k,
      ...getApiKeySelfServiceSettings(typeof k.id === "string" ? k.id : ""),
      key: maskStoredApiKey(k.key),
    }));

    return NextResponse.json({
      keys: maskedKeys,
      total,
      allowKeyReveal: isApiKeyRevealEnabled(),
    });
  } catch (error) {
    log.error("keys", "Error fetching keys", error);
    return NextResponse.json({ error: "Failed to fetch keys" }, { status: 500 });
  }
}

// POST /api/keys - Create new API key
export async function POST(request) {
  const authError = await requireManagementAuth(request);
  if (authError) return authError;

  try {
    const body = await request.json();

    // Zod validation
    const validation = validateBody(createKeySchema, body);
    if (isValidationFailure(validation)) {
      return NextResponse.json({ error: validation.error }, { status: 400 });
    }
    const {
      name,
      noLog,
      scopes,
      allowedConnections,
      allowUsageCommand,
      usageLimitEnabled,
      dailyUsageLimitUsd,
      weeklyUsageLimitUsd,
      fiveHourUsageLimitUsd,
      chaosModeEnabled,
    } = validation.data;

    const normalizedDailyUsageLimitUsd =
      dailyUsageLimitUsd !== undefined
        ? parseNullablePositiveNumber(dailyUsageLimitUsd)
        : undefined;
    const normalizedWeeklyUsageLimitUsd =
      weeklyUsageLimitUsd !== undefined
        ? parseNullablePositiveNumber(weeklyUsageLimitUsd)
        : undefined;
    const normalizedFiveHourUsageLimitUsd =
      fiveHourUsageLimitUsd !== undefined
        ? parseNullablePositiveNumber(fiveHourUsageLimitUsd)
        : undefined;

    // Always get machineId from server
    const machineId = await getConsistentMachineId();
    const normalizedScopes = normalizeSelfServiceScopesForCreate(scopes);
    const apiKey = await createApiKey(name, machineId, normalizedScopes, { allowedConnections });
    if (
      noLog === true ||
      allowUsageCommand === true ||
      usageLimitEnabled === true ||
      normalizedDailyUsageLimitUsd !== undefined ||
      normalizedWeeklyUsageLimitUsd !== undefined ||
      normalizedFiveHourUsageLimitUsd !== undefined ||
      chaosModeEnabled === true
    ) {
      await updateApiKeyPermissions(apiKey.id, {
        ...(noLog === true && { noLog: true }),
        ...(allowUsageCommand === true && { allowUsageCommand: true }),
        ...(usageLimitEnabled === true && { usageLimitEnabled: true }),
        ...(normalizedDailyUsageLimitUsd !== undefined && {
          dailyUsageLimitUsd: normalizedDailyUsageLimitUsd,
        }),
        ...(normalizedWeeklyUsageLimitUsd !== undefined && {
          weeklyUsageLimitUsd: normalizedWeeklyUsageLimitUsd,
        }),
        ...(normalizedFiveHourUsageLimitUsd !== undefined && {
          fiveHourUsageLimitUsd: normalizedFiveHourUsageLimitUsd,
        }),
        ...(chaosModeEnabled === true && { chaosModeEnabled: true }),
      });
    }

    // Auto sync to Cloud if enabled — fire-and-forget. Cloud sync is a
    // background side-effect, not part of the key-creation contract, and it
    // performs an outbound network call. Awaiting it here blocked the HTTP
    // response on a slow/unreachable Cloud endpoint (e.g. a fresh/offline
    // install with a misconfigured or unreachable CLOUD_URL): the request
    // would hang until the fetch settled or timed out (#6570). Errors inside
    // syncKeysToCloudIfEnabled() are already caught and logged internally, so
    // this is safe to leave unawaited.
    void syncKeysToCloudIfEnabled();

    return NextResponse.json(
      {
        key: apiKey.key,
        name: apiKey.name,
        id: apiKey.id,
        machineId: apiKey.machineId,
        allowedConnections: apiKey.allowedConnections,
        noLog: noLog === true,
        allowUsageCommand: allowUsageCommand === true,
        usageLimitEnabled: usageLimitEnabled === true,
        dailyUsageLimitUsd: normalizedDailyUsageLimitUsd ?? null,
        weeklyUsageLimitUsd: normalizedWeeklyUsageLimitUsd ?? null,
        fiveHourUsageLimitUsd: normalizedFiveHourUsageLimitUsd ?? null,
        chaosModeEnabled: chaosModeEnabled === true,
        streamDefaultMode: "legacy",
        compressionEnabled: true,
        cacheDefaultMode: "legacy",
      },
      { status: 201 }
    );
  } catch (error) {
    log.error("keys", "Error creating key", error);
    return NextResponse.json({ error: "Failed to create key" }, { status: 500 });
  }
}
