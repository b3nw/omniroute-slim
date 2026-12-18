/**
 * Optional-sharp image normalization.
 *
 * Rationale:
 * OpenAI resizes images to a long-edge cap of 2048px server-side, Anthropic applies
 * a similar cap. Downscaling client-side before upload reduces tokens/latency without
 * changing model behavior. `sharp` is loaded via dynamic import so that a platform
 * where its native binary fails to load never crashes the request path — it just
 * falls back to a passthrough (original buffer, unresized).
 */

const DEFAULT_MAX_LONG_EDGE = 2048;

// The callable factory is sharp's default export; `typeof import("sharp")` is the
// module namespace and is not callable under this tsconfig (TS2349).
type SharpModule = (typeof import("sharp"))["default"];
let sharpPromise: Promise<SharpModule | null> | null = null;

async function loadSharp(): Promise<SharpModule | null> {
  if (!sharpPromise) {
    sharpPromise = import("sharp").then((m) => (m.default ?? m) as SharpModule).catch(() => null);
  }
  return sharpPromise;
}

export async function normalizeImageBuffer(
  input: Buffer,
  opts?: { maxLongEdge?: number }
): Promise<{ buffer: Buffer; mime: string | null; resized: boolean }> {
  const maxLongEdge = opts?.maxLongEdge ?? DEFAULT_MAX_LONG_EDGE;
  const sharp = await loadSharp();
  if (!sharp) return { buffer: input, mime: null, resized: false };
  try {
    const img = sharp(input, { failOn: "error" });
    const meta = await img.metadata();
    const long = Math.max(meta.width ?? 0, meta.height ?? 0);
    if (!long || long <= maxLongEdge) {
      return { buffer: input, mime: meta.format ? `image/${meta.format}` : null, resized: false };
    }
    const buffer = await img
      .resize({ width: maxLongEdge, height: maxLongEdge, fit: "inside", withoutEnlargement: true })
      .toBuffer();
    return { buffer, mime: meta.format ? `image/${meta.format}` : null, resized: true };
  } catch {
    return { buffer: input, mime: null, resized: false };
  }
}

export async function normalizeDataUri(
  dataUri: string,
  opts?: { maxLongEdge?: number }
): Promise<string> {
  try {
    const match = /^data:([^;,]+);base64,(.*)$/s.exec(dataUri);
    if (!match) return dataUri;
    const input = Buffer.from(match[2], "base64");
    if (!input.length) return dataUri;
    const out = await normalizeImageBuffer(input, opts);
    if (!out.resized) return dataUri;
    return `data:${match[1]};base64,${out.buffer.toString("base64")}`;
  } catch {
    return dataUri;
  }
}

// ── Request image fitting (Pi coding agent's strategy) ──
// Clients such as Amp send attachments and screenshots at full resolution. Models
// downscale them anyway, but the bytes still cost bandwidth, upstream per-image limits
// (Anthropic: 5 MB) and every later turn that replays the history. Fit each inline
// image to 2000x2000 px and under 4.5 MB of base64, as Pi does, before translation.

const FIT_MAX_EDGE = 2000;
const FIT_MAX_BASE64_BYTES = 4.5 * 1024 * 1024;
const FIT_JPEG_QUALITIES = [80, 85, 70, 55, 40];
const FIT_CACHE_MAX_BYTES = 128 * 1024 * 1024;

type FittedImage = { mime: string; data: string } | null;
const fitCache = new Map<string, FittedImage>();
let fitCacheBytes = 0;

function base64Length(byteLength: number): number {
  return Math.ceil(byteLength / 3) * 4;
}

/**
 * Re-encode an image so it fits FIT_MAX_EDGE and FIT_MAX_BASE64_BYTES: resize, keep
 * the smaller of PNG and JPEG q80, then lower JPEG quality, then shrink by 25% per step.
 * Returns null when the image already fits, cannot be decoded, or cannot be fitted.
 */
export async function fitImageBuffer(
  input: Buffer
): Promise<{ buffer: Buffer; mime: string } | null> {
  const sharp = await loadSharp();
  if (!sharp) return null;
  try {
    const meta = await sharp(input, { failOn: "error" }).metadata();
    const width = meta.autoOrient?.width ?? meta.width ?? 0;
    const height = meta.autoOrient?.height ?? meta.height ?? 0;
    if (!width || !height) return null;
    if (
      width <= FIT_MAX_EDGE &&
      height <= FIT_MAX_EDGE &&
      base64Length(input.length) < FIT_MAX_BASE64_BYTES
    ) {
      return null;
    }
    const scale = Math.min(1, FIT_MAX_EDGE / width, FIT_MAX_EDGE / height);
    let w = Math.max(1, Math.round(width * scale));
    let h = Math.max(1, Math.round(height * scale));
    const fits = (b: Buffer) => base64Length(b.length) < FIT_MAX_BASE64_BYTES;
    for (;;) {
      const resized = sharp(input, { failOn: "error" })
        .rotate()
        .resize(w, h, { fit: "fill", kernel: "lanczos3" });
      const jpeg = (quality: number) =>
        resized.clone().flatten({ background: "#ffffff" }).jpeg({ quality }).toBuffer();
      const png = await resized.clone().png().toBuffer();
      const jpeg80 = await jpeg(FIT_JPEG_QUALITIES[0]);
      const preferred =
        jpeg80.length < png.length
          ? [
              { buffer: jpeg80, mime: "image/jpeg" },
              { buffer: png, mime: "image/png" },
            ]
          : [
              { buffer: png, mime: "image/png" },
              { buffer: jpeg80, mime: "image/jpeg" },
            ];
      for (const candidate of preferred) if (fits(candidate.buffer)) return candidate;
      for (const quality of FIT_JPEG_QUALITIES.slice(1)) {
        const buffer = await jpeg(quality);
        if (fits(buffer)) return { buffer, mime: "image/jpeg" };
      }
      if (w === 1 && h === 1) return null;
      w = Math.max(1, Math.floor(w * 0.75));
      h = Math.max(1, Math.floor(h * 0.75));
    }
  } catch {
    return null;
  }
}

async function fitBase64Image(data: string): Promise<FittedImage> {
  const { createHash } = await import("node:crypto");
  const key = createHash("sha256").update(data).digest("base64");
  if (fitCache.has(key)) {
    const hit = fitCache.get(key) ?? null;
    fitCache.delete(key);
    fitCache.set(key, hit);
    return hit;
  }
  const input = Buffer.from(data, "base64");
  const fitted = input.length ? await fitImageBuffer(input) : null;
  const result = fitted ? { mime: fitted.mime, data: fitted.buffer.toString("base64") } : null;
  if (result) {
    console.log(
      `[ImageFit] ${(data.length / 1048576).toFixed(2)} MB -> ${result.mime} ${(result.data.length / 1048576).toFixed(2)} MB`
    );
  }
  fitCache.set(key, result);
  fitCacheBytes += (result?.data.length ?? 0) + 64;
  for (const [oldKey, oldValue] of fitCache) {
    if (fitCacheBytes <= FIT_CACHE_MAX_BYTES) break;
    fitCache.delete(oldKey);
    fitCacheBytes -= (oldValue?.data.length ?? 0) + 64;
  }
  return result;
}

const isImageMime = (value: unknown): value is string =>
  typeof value === "string" && value.toLowerCase().startsWith("image/");

async function fitImageDataUri(uri: string): Promise<string> {
  // indexOf, not a regex: a backtracking regex over a multi-MB data URI can exhaust
  // V8's regexp stack in long-running processes.
  const marker = uri.indexOf(";base64,");
  if (marker < 0) return uri;
  const fitted = await fitBase64Image(uri.slice(marker + 8));
  return fitted ? `data:${fitted.mime};base64,${fitted.data}` : uri;
}

async function fitNode(node: unknown): Promise<unknown> {
  if (Array.isArray(node)) {
    let out: unknown[] | null = null;
    for (let i = 0; i < node.length; i++) {
      const next = await fitNode(node[i]);
      if (next !== node[i]) (out ??= node.slice())[i] = next;
    }
    return out ?? node;
  }
  if (!node || typeof node !== "object") return node;
  const obj = node as Record<string, unknown>;
  // Anthropic `{type:"base64", media_type, data}` and Gemini `inlineData {mimeType, data}`.
  const mimeKey = isImageMime(obj.media_type)
    ? "media_type"
    : isImageMime(obj.mimeType)
      ? "mimeType"
      : null;
  if (
    mimeKey &&
    typeof obj.data === "string" &&
    (obj.type === "base64" || mimeKey === "mimeType")
  ) {
    const fitted = await fitBase64Image(obj.data);
    return fitted ? { ...obj, [mimeKey]: fitted.mime, data: fitted.data } : obj;
  }
  let out: Record<string, unknown> | null = null;
  for (const [key, value] of Object.entries(obj)) {
    // OpenAI `image_url.url` and Responses `input_image.image_url` data URIs.
    const next =
      typeof value === "string"
        ? (key === "url" || key === "image_url") && value.startsWith("data:image/")
          ? await fitImageDataUri(value)
          : value
        : await fitNode(value);
    if (next !== value) (out ??= { ...obj })[key] = next;
  }
  return out ?? obj;
}

/**
 * Fit every inline base64 image in a request body (any client format). Returns the
 * same object when nothing changed. Disable with OMNIROUTE_IMAGE_FIT=off.
 */
export async function fitRequestImages<T>(body: T): Promise<T> {
  if (process.env.OMNIROUTE_IMAGE_FIT === "off") return body;
  try {
    return (await fitNode(body)) as T;
  } catch {
    return body;
  }
}
