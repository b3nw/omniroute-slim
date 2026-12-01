import { Buffer } from "node:buffer";

export type PayloadDelta = {
  attempts?: number;
  uploadBytes?: number;
  downloadBytes?: number;
  knownUploadAttempts?: number;
  completedDownloads?: number;
  failedAttempts?: number;
  cancelledDownloads?: number;
  erroredDownloads?: number;
};

/** Submitted body size, NOT proof that a socket transmitted it. Never consumes a body. */
export function submittedBodyBytes(
  input: unknown,
  options: { body?: unknown } = {}
): number | null {
  const body = options.body;
  if (body == null) {
    if (typeof Request !== "undefined" && input instanceof Request && input.body) return null;
    return 0;
  }
  if (typeof body === "string") return Buffer.byteLength(body, "utf8");
  if (body instanceof URLSearchParams) return Buffer.byteLength(body.toString(), "utf8");
  if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) return body.byteLength;
  if (typeof Blob !== "undefined" && body instanceof Blob) return body.size;
  return null;
}

/** One raw send; retries call this independently. The recorder must never break transport. */
export async function meterPayloadAttempt(
  send: () => Promise<Response>,
  input: unknown,
  options: { body?: unknown; signal?: AbortSignal | null },
  record: ((delta: PayloadDelta) => void) | null | undefined,
  adapt?: (response: Response) => Promise<Response>
): Promise<Response> {
  if (!record) {
    const raw = await send();
    const response = adapt ? await adapt(raw) : raw;
    if (response !== raw) preservePayloadResponseIdentity(response, raw);
    return response;
  }
  const note = (delta: PayloadDelta) => {
    try {
      record(delta);
    } catch {
      /* The owning recorder reports failures, not payloads. */
    }
  };
  const upload = submittedBodyBytes(input, options);
  note({ attempts: 1, uploadBytes: upload ?? 0, knownUploadAttempts: upload === null ? 0 : 1 });
  let response: Response;
  try {
    const raw = await send();
    response = adapt ? await adapt(raw) : raw;
    if (response !== raw) preservePayloadResponseIdentity(response, raw);
  } catch (error) {
    note({ failedAttempts: 1 });
    throw error;
  }
  const body = response.body;
  if (!body) {
    note({ completedDownloads: 1 });
    return response;
  }
  const signal =
    options.signal ??
    (typeof Request !== "undefined" && input instanceof Request ? input.signal : undefined);
  return trackPayloadResponse(response, body, signal, note);
}

function toUint8Array(value: ArrayBufferView): Uint8Array {
  return value instanceof Uint8Array
    ? value
    : new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
}

function trackPayloadResponse(
  response: Response,
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal | null | undefined,
  note: (delta: PayloadDelta) => void
): Response {
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let pendingChunk: Uint8Array | null = null;
  let settled = false;
  let cancelled = false;
  const finish = (delta: PayloadDelta) => {
    if (settled) return;
    settled = true;
    signal?.removeEventListener("abort", onAbort);
    note(delta);
  };
  const onAbort = () => finish({ cancelledDownloads: 1 });
  signal?.addEventListener("abort", onAbort, { once: true });
  if (signal?.aborted) onAbort();
  const wrapped = new ReadableStream(
    {
      type: "bytes",
      async pull(controller) {
        try {
          let chunk = pendingChunk;
          pendingChunk = null;
          while (!chunk || chunk.byteLength === 0) {
            reader ??= body.getReader();
            const result = await reader.read();
            if (cancelled) return;
            if (result.done) {
              finish({ completedDownloads: 1 });
              reader.releaseLock();
              controller.close();
              controller.byobRequest?.respond(0);
              return;
            }
            chunk = toUint8Array(result.value);
          }
          const byob = controller.byobRequest;
          if (byob?.view) {
            const view = byob.view;
            const toCopy = Math.min(chunk.byteLength, view.byteLength);
            new Uint8Array(view.buffer, view.byteOffset, toCopy).set(chunk.subarray(0, toCopy));
            if (toCopy < chunk.byteLength) pendingChunk = chunk.subarray(toCopy);
            note({ downloadBytes: toCopy });
            byob.respond(toCopy);
          } else {
            // Byte streams detach enqueued buffers; copy so pooled Buffers/views stay safe.
            const transferable = new Uint8Array(chunk.byteLength);
            transferable.set(chunk);
            note({ downloadBytes: chunk.byteLength });
            controller.enqueue(transferable);
          }
        } catch (error) {
          if (cancelled) return;
          finish({ erroredDownloads: 1 });
          reader?.releaseLock();
          controller.error(error);
        }
      },
      async cancel(reason) {
        cancelled = true;
        pendingChunk = null;
        finish({ cancelledDownloads: 1 });
        try {
          if (reader) await reader.cancel(reason);
          else await body.cancel(reason);
        } finally {
          reader?.releaseLock();
        }
      },
    },
    { highWaterMark: 0 }
  );
  const result = new Response(wrapped, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
  preservePayloadResponseIdentity(result, response);
  return result;
}

function preservePayloadResponseIdentity(target: Response, source: Response): void {
  for (const key of ["url", "redirected", "type"] as const) {
    Object.defineProperty(target, key, { value: source[key], configurable: true });
  }
  const proto = Object.getPrototypeOf(target) as { clone?: () => Response } | null;
  const baseClone = typeof proto?.clone === "function" ? proto.clone : Response.prototype.clone;
  Object.defineProperty(target, "clone", {
    value(this: Response): Response {
      const cloned = baseClone.call(this);
      preservePayloadResponseIdentity(cloned, this);
      return cloned;
    },
    configurable: true,
    writable: true,
  });
}
