import {
  buildBedrockNativeInferenceProfilesUrl,
  buildBedrockNativeModelsUrl,
  extractBedrockFoundationModelIdFromArn,
  normalizeBedrockDiscoveredModels,
  resolveBedrockRegion,
  type BedrockDiscoveredModel,
} from "../config/bedrock.ts";

export type BedrockNativeFetch = (url: string, init: RequestInit) => Promise<Response>;

export type BedrockNativeDiscoveryResult = {
  region: string;
  models: BedrockDiscoveredModel[];
  foundationModelsResponse: unknown;
  inferenceProfilesResponse: unknown;
  warnings: string[];
};

export class BedrockNativeApiError extends Error {
  readonly status: number | null;
  readonly code: string | null;
  readonly url: string;
  readonly body: unknown;

  constructor(
    message: string,
    options: { status?: number | null; code?: string | null; url: string; body?: unknown }
  ) {
    super(message);
    this.name = "BedrockNativeApiError";
    this.status = typeof options.status === "number" ? options.status : null;
    this.code = typeof options.code === "string" ? options.code : null;
    this.url = options.url;
    this.body = options.body ?? null;
  }
}

export function isBedrockNativeApiError(error: unknown): error is BedrockNativeApiError {
  return error instanceof BedrockNativeApiError;
}

export function isBedrockNativeAuthError(error: unknown): boolean {
  return isBedrockNativeApiError(error) && (error.status === 401 || error.status === 403);
}

export function buildBedrockNativeHeaders(
  apiKey: string | null | undefined,
  extraHeaders: Record<string, string> = {}
): Record<string, string> {
  return {
    Accept: "application/json",
    "Content-Type": "application/json",
    ...(apiKey ? { Authorization: "Bearer " + apiKey } : {}),
    ...extraHeaders,
  };
}

async function readJsonOrText(response: Response): Promise<unknown> {
  const text = await response.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function getErrorMessage(body: unknown, fallback: string): string {
  if (body && typeof body === "object") {
    const record = body as Record<string, unknown>;
    const message = record.message || record.Message || record.error || record.errorMessage;
    if (typeof message === "string" && message.trim()) return message.trim();
  }
  if (typeof body === "string" && body.trim()) return body.trim();
  return fallback;
}

async function fetchBedrockJson(
  fetcher: BedrockNativeFetch,
  url: string,
  apiKey: string,
  init: RequestInit = {}
): Promise<unknown> {
  const headers = buildBedrockNativeHeaders(apiKey, {
    ...((init.headers as Record<string, string> | undefined) || {}),
  });
  const response = await fetcher(url, {
    ...init,
    method: init.method || "GET",
    headers,
  });
  const body = await readJsonOrText(response);

  if (!response.ok) {
    throw new BedrockNativeApiError(
      getErrorMessage(body, "Bedrock API request failed with " + response.status),
      { status: response.status, url, body }
    );
  }

  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new BedrockNativeApiError("Bedrock returned invalid JSON models payload", {
      status: 502,
      code: "UPSTREAM_INVALID_RESPONSE",
      url,
      body,
    });
  }

  return body;
}

function hasValidBedrockFoundationSummary(item: unknown): boolean {
  if (!item || typeof item !== "object" || Array.isArray(item)) return false;
  const id = (item as { modelId?: unknown }).modelId;
  return typeof id === "string" && id.trim().length > 0;
}

function hasValidBedrockInferenceProfileSummary(item: unknown): boolean {
  if (!item || typeof item !== "object" || Array.isArray(item)) return false;
  const profile = item as { inferenceProfileId?: unknown; models?: unknown };
  if (typeof profile.inferenceProfileId === "string" && profile.inferenceProfileId.trim()) {
    return true;
  }
  if (Array.isArray(profile.models)) {
    return profile.models.some((entry) => {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false;
      const arn = (entry as { modelArn?: unknown }).modelArn;
      return extractBedrockFoundationModelIdFromArn(arn) !== null;
    });
  }
  return false;
}

async function fetchInferenceProfiles(
  fetcher: BedrockNativeFetch,
  region: string,
  apiKey: string
): Promise<{ inferenceProfileSummaries: unknown[] }> {
  const summaries: unknown[] = [];
  let nextToken: string | null = null;

  do {
    const url = buildBedrockNativeInferenceProfilesUrl(region, { nextToken });
    const data = await fetchBedrockJson(fetcher, url, apiKey);
    const record = data as Record<string, unknown>;
    if (!Array.isArray(record.inferenceProfileSummaries)) {
      throw new BedrockNativeApiError(
        "Bedrock inference profiles response missing inferenceProfileSummaries array",
        { status: 502, code: "UPSTREAM_INVALID_RESPONSE", url, body: data }
      );
    }
    const pageSummaries = record.inferenceProfileSummaries;
    if (pageSummaries.length > 0 && !pageSummaries.some(hasValidBedrockInferenceProfileSummary)) {
      throw new BedrockNativeApiError(
        "Bedrock inference profiles response contained no valid profile entries",
        { status: 502, code: "UPSTREAM_INVALID_RESPONSE", url, body: data }
      );
    }
    summaries.push(...pageSummaries);
    nextToken = typeof record.nextToken === "string" && record.nextToken ? record.nextToken : null;
  } while (nextToken);

  return { inferenceProfileSummaries: summaries };
}

export async function discoverBedrockNativeModels({
  apiKey,
  providerSpecificData,
  fetcher = fetch,
}: {
  apiKey: string;
  providerSpecificData?: unknown;
  fetcher?: BedrockNativeFetch;
}): Promise<BedrockNativeDiscoveryResult> {
  const region = resolveBedrockRegion(providerSpecificData);
  const foundationModelsUrl = buildBedrockNativeModelsUrl(region);
  const foundationModelsResponse = await fetchBedrockJson(fetcher, foundationModelsUrl, apiKey);
  const foundationRecord = foundationModelsResponse as Record<string, unknown>;
  if (!Array.isArray(foundationRecord.modelSummaries)) {
    throw new BedrockNativeApiError(
      "Bedrock foundation models response missing modelSummaries array",
      {
        status: 502,
        code: "UPSTREAM_INVALID_RESPONSE",
        url: foundationModelsUrl,
        body: foundationModelsResponse,
      }
    );
  }
  if (
    foundationRecord.modelSummaries.length > 0 &&
    !foundationRecord.modelSummaries.some(hasValidBedrockFoundationSummary)
  ) {
    throw new BedrockNativeApiError(
      "Bedrock foundation models response contained no valid modelId entries",
      {
        status: 502,
        code: "UPSTREAM_INVALID_RESPONSE",
        url: foundationModelsUrl,
        body: foundationModelsResponse,
      }
    );
  }

  let inferenceProfilesResponse: unknown = { inferenceProfileSummaries: [] };
  const warnings: string[] = [];

  try {
    inferenceProfilesResponse = await fetchInferenceProfiles(fetcher, region, apiKey);
  } catch (error) {
    if (
      isBedrockNativeAuthError(error) ||
      (isBedrockNativeApiError(error) && error.code === "UPSTREAM_INVALID_RESPONSE")
    ) {
      throw error;
    }
    const message = error instanceof Error ? error.message : String(error || "unknown error");
    warnings.push("Bedrock inference profiles unavailable: " + message);
  }

  return {
    region,
    foundationModelsResponse,
    inferenceProfilesResponse,
    models: normalizeBedrockDiscoveredModels(foundationModelsResponse, inferenceProfilesResponse),
    warnings,
  };
}
