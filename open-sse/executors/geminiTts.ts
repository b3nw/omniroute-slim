import { Buffer } from "node:buffer";
import { extractInlineAudio, parsePcmSampleRate, pcmToWav } from "./vertexMedia.ts";
import { CORS_HEADERS } from "../utils/cors.ts";
import { upstreamErrorResponse } from "../utils/audioResponse.ts";
import { errorResponse } from "../utils/error.ts";
import {
  incrementRequestCount,
  incrementTokenUsage,
  markTrustedGeminiPreDispatchResponse,
  releaseGeminiQuotaReservation,
  reserveGeminiPreDispatchLimit,
  type GeminiKeyTierSource,
  type GeminiQuotaReservation,
  type GeminiRateLimitOverrides,
} from "../services/geminiRateLimitTracker.ts";
import { observeGemini429Response } from "../services/geminiQuotaSelfHeal.ts";

type GeminiTtsCredentials = GeminiKeyTierSource & {
  apiKey?: string | null;
  accessToken?: string | null;
  connectionId?: string | null;
  rateLimitOverrides?: GeminiRateLimitOverrides | null;
};

export class GeminiTtsUpstreamError extends Error {
  constructor(
    public readonly response: Response,
    public readonly body: string
  ) {
    super(`Gemini TTS upstream error (${response.status})`);
  }
}

export async function geminiGenerateSpeech(
  credentials: GeminiTtsCredentials,
  options: {
    model: string;
    text: string;
    voice: string;
    connectionId?: string | null;
    signal?: AbortSignal | null;
    /** Internal flag when caller already atomically reserved the RPM/RPD slot. */
    skipRequestCount?: boolean;
  }
): Promise<Buffer> {
  const connId = options.connectionId || credentials?.connectionId || null;
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (credentials.apiKey) {
    headers["x-goog-api-key"] = credentials.apiKey;
  } else if (credentials.accessToken) {
    headers.Authorization = `Bearer ${credentials.accessToken}`;
  }

  const serializedBody = JSON.stringify({
    contents: [{ parts: [{ text: options.text }] }],
    generationConfig: {
      responseModalities: ["AUDIO"],
      speechConfig: {
        voiceConfig: {
          prebuiltVoiceConfig: { voiceName: options.voice },
        },
      },
    },
  });

  if (options.signal?.aborted) {
    const reason = options.signal.reason;
    throw reason instanceof Error
      ? reason
      : Object.assign(new Error("Request aborted"), { name: "AbortError" });
  }

  if (!options.skipRequestCount) {
    incrementRequestCount(options.model, connId);
  }

  const response = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(options.model)}:generateContent`,
    {
      method: "POST",
      headers,
      body: serializedBody,
      ...(options.signal ? { signal: options.signal } : {}),
    }
  );
  if (!response.ok) {
    const errorBody = await response.text();
    if (response.status === 429) {
      observeGemini429Response(options.model, errorBody, connId);
    }
    throw new GeminiTtsUpstreamError(response, errorBody);
  }

  const json = (await response.json()) as {
    usageMetadata?: { promptTokenCount?: number };
  };
  const promptTokens = json?.usageMetadata?.promptTokenCount;
  if (typeof promptTokens === "number" && promptTokens > 0) {
    incrementTokenUsage(options.model, promptTokens, connId);
  }
  const inline = extractInlineAudio(json);
  if (!inline) throw new Error("Gemini TTS response did not contain audio data");
  return pcmToWav(Buffer.from(inline.base64, "base64"), parsePcmSampleRate(inline.mimeType));
}

export async function handleGeminiTtsSpeech(
  credentials: GeminiTtsCredentials,
  options: {
    model: string;
    text: string;
    voice?: unknown;
    connectionId?: string | null;
    signal?: AbortSignal | null;
  }
): Promise<Response> {
  const connId = options.connectionId || credentials?.connectionId || null;
  const resolvedVoice =
    typeof options.voice === "string" && options.voice.trim() ? options.voice.trim() : "Kore";

  if (options.signal?.aborted) {
    return errorResponse(499, "Request aborted");
  }

  // Atomically check AND reserve RPM/RPD slot synchronously before awaiting upstream I/O
  let reservation: GeminiQuotaReservation | null = null;
  let reserved = false;
  try {
    const limitCheck = reserveGeminiPreDispatchLimit(options.model, {
      connectionId: connId,
      rateLimitOverrides: credentials?.rateLimitOverrides ?? null,
      credentials,
    });
    if (!limitCheck.allowed) {
      const response = new Response(
        JSON.stringify({
          error: {
            message: limitCheck.message || `Gemini TTS rate limit reached for ${options.model}`,
            type: "rate_limit_error",
            code: limitCheck.errorCode,
          },
        }),
        {
          status: 429,
          headers: {
            ...CORS_HEADERS,
            "Content-Type": "application/json",
            ...(limitCheck.retryAfterSeconds
              ? { "Retry-After": String(limitCheck.retryAfterSeconds) }
              : {}),
          },
        }
      );
      if (limitCheck.errorCode && limitCheck.exhaustedBucket) {
        markTrustedGeminiPreDispatchResponse(response, {
          code: limitCheck.errorCode,
          bucket: limitCheck.exhaustedBucket,
          retryAfterMs: limitCheck.retryAfterMs,
        });
      }
      return response;
    }
    reservation = limitCheck.reservation ?? null;
    reserved = Boolean(reservation);
  } catch {
    // fail-open
  }

  try {
    const wav = await geminiGenerateSpeech(credentials, {
      model: options.model,
      text: options.text,
      voice: resolvedVoice,
      connectionId: connId,
      signal: options.signal,
      skipRequestCount: reserved,
    });
    return new Response(new Uint8Array(wav), {
      status: 200,
      headers: { ...CORS_HEADERS, "Content-Type": "audio/wav" },
    });
  } catch (error) {
    if (options.signal?.aborted && reservation && !(error instanceof GeminiTtsUpstreamError)) {
      releaseGeminiQuotaReservation(reservation);
    }
    if (error instanceof GeminiTtsUpstreamError) {
      return upstreamErrorResponse(error.response, error.body);
    }
    const message = error instanceof Error ? error.message : String(error);
    return errorResponse(500, `Speech request failed: ${message}`);
  }
}
