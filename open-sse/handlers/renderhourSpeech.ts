/**
 * RenderHour (renderhour.com) text-to-speech: the OpenAI `input` becomes a RenderHour job's
 * `text`; the finished file is downloaded within the job's deadline and sent back. RenderHour
 * picks the voice of each model, so `voice` is not sent. Job API shared with images and video
 * (./mediaGeneration/renderhour.ts).
 */

import { CORS_HEADERS } from "../utils/cors.ts";
import { errorResponse } from "../utils/error.ts";
import {
  downloadRenderhourOutput,
  renderhourBaseUrl,
  renderhourFailure,
  renderhourNumber,
  renderhourToken,
  runRenderhourJob,
  startRenderhourDeadline,
} from "./mediaGeneration/renderhour.ts";

export async function handleRenderhourSpeech({
  providerConfig,
  body,
  modelId,
  credentials,
  signal = null,
}: {
  providerConfig: { baseUrl: string };
  body: Record<string, unknown>;
  modelId: string;
  credentials: unknown;
  signal?: AbortSignal | null;
}): Promise<Response> {
  const token = renderhourToken(credentials);
  if (!token) {
    return errorResponse(401, "RenderHour needs an API key or a signed-in RenderHour account");
  }
  const text = typeof body.input === "string" ? body.input.trim() : "";
  if (!text) return errorResponse(400, "input is required");

  const deadline = startRenderhourDeadline(renderhourNumber(body.timeout_ms, 180_000), signal);
  try {
    const result = await runRenderhourJob({
      baseUrl: renderhourBaseUrl(credentials, providerConfig.baseUrl),
      token,
      request: { model: modelId, text },
      deadline,
      pollIntervalMs: renderhourNumber(body.poll_interval_ms, 2000),
    });
    if (result.ok === false) return errorResponse(result.status, result.error);
    // Read whole, so a refused or stalled download is an error status and not a 200 stream.
    const audio = await downloadRenderhourOutput(result.job.outputs[0]?.url, deadline);
    return new Response(audio.bytes, {
      status: 200,
      headers: { ...CORS_HEADERS, "Content-Type": audio.contentType || "audio/mpeg" },
    });
  } catch (err) {
    const failure = renderhourFailure(err, deadline.signal);
    return errorResponse(failure.status, failure.error);
  } finally {
    deadline.dispose();
  }
}
