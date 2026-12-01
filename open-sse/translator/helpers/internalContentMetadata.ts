/**
 * Internal metadata that OpenAI-shaped content blocks can carry inside the
 * pipeline but that no non-Gemini wire format accepts:
 *
 *   - `mime_type` / `mimeType`: the /v1beta ingress keeps the caller's MIME on
 *     media parts so Gemini-family egress can rebuild `inlineData` / `fileData`;
 *   - `thoughtSignature` / `thought_signature` / `reasoning_signature`: Gemini
 *     thought-signature replay metadata;
 *   - `_omniroute*`: OmniRoute-only markers.
 *
 * Gemini-family translators read these before this point; every other egress
 * strips them (strict upstreams reject unknown content-part keys with 400).
 */

import { isDataUri, parseBase64DataUri } from "./dataUri.ts";

export { isDataUri };

const INTERNAL_CONTENT_BLOCK_KEYS = new Set([
  "mime_type",
  "mimeType",
  "thoughtSignature",
  "thought_signature",
  "reasoning_signature",
]);
const INTERNAL_KEY_PREFIX = "_omniroute";

function isInternalContentBlockKey(key: string): boolean {
  return INTERNAL_CONTENT_BLOCK_KEYS.has(key) || key.startsWith(INTERNAL_KEY_PREFIX);
}

/**
 * Drop internal metadata keys from one content block, whatever its `type`.
 * Non-mutating: returns the same reference when there is nothing to strip.
 */
export function stripInternalContentBlockMetadata<T>(block: T): T {
  if (!block || typeof block !== "object" || Array.isArray(block)) return block;
  const record = block as Record<string, unknown>;
  const keys = Object.keys(record);
  if (!keys.some(isInternalContentBlockKey)) return block;
  const clean: Record<string, unknown> = {};
  for (const key of keys) {
    if (!isInternalContentBlockKey(key)) clean[key] = record[key];
  }
  return clean as T;
}

/** Strip every block of a content array; returns the same array when nothing changed. */
export function stripInternalContentArrayMetadata<T>(content: T[]): T[] {
  const clean = content.map(stripInternalContentBlockMetadata);
  return clean.some((block, i) => block !== content[i]) ? clean : content;
}

/**
 * Per-part Gemini thought signature an internal media block carries (the /v1beta ingress
 * records a signed `inlineData` / `fileData` part's signature on that exact block), for
 * Gemini-family egress to restore onto the rebuilt part.
 */
export function readBlockThoughtSignature(block: unknown): string | undefined {
  if (!block || typeof block !== "object" || Array.isArray(block)) return undefined;
  const record = block as Record<string, unknown>;
  for (const sig of [record.thought_signature, record.thoughtSignature]) {
    if (typeof sig === "string" && sig) return sig;
  }
  return undefined;
}

/**
 * `{ url, mime }` of an internal `{ type: "file_url" }` block (the /v1beta ingress shape
 * for a non-image `fileData` part), read BEFORE the metadata is stripped; null for any
 * other block. No non-Gemini wire format accepts `file_url`, so every non-Gemini egress
 * maps it to a native file part or to `formatFileUrlFallback` text.
 */
export function readFileUrlBlock(block: unknown): { url: string; mime?: string } | null {
  if (!block || typeof block !== "object" || Array.isArray(block)) return null;
  const record = block as Record<string, unknown>;
  if (record.type !== "file_url") return null;
  const fileUrl = record.file_url;
  const nested =
    fileUrl && typeof fileUrl === "object" && !Array.isArray(fileUrl)
      ? (fileUrl as Record<string, unknown>)
      : {};
  const rawUrl = typeof fileUrl === "string" ? fileUrl : nested.url;
  const url = typeof rawUrl === "string" ? rawUrl.trim() : "";
  const mime = record.mime_type ?? record.mimeType ?? nested.mime_type;
  return typeof mime === "string" && mime.trim() ? { url, mime: mime.trim() } : { url };
}

/**
 * Text stand-in for a file reference a target cannot fetch or embed. An inline data: URI
 * is never spelled out (its base64 payload is not a useful reference).
 */
export function formatFileUrlFallback(url: string, mime?: string): string {
  if (!url) return "[Attached file]";
  if (isDataUri(url)) return mime ? `[Attached file (${mime})]` : "[Attached file]";
  return mime ? `[Attached file (${mime}): ${url}]` : `[Attached file: ${url}]`;
}

/** `formatFileUrlFallback` for a `file_url` block; null for any other block. */
export function fileUrlFallbackText(block: unknown): string | null {
  const info = readFileUrlBlock(block);
  return info ? formatFileUrlFallback(info.url, info.mime) : null;
}

type BlockRecord = Record<string, unknown>;

const asBlockRecord = (value: unknown): BlockRecord | null =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as BlockRecord) : null;

const trimmedString = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

/** `url` of a `{ key: "..." }` / `{ key: { url } }` field. */
const nestedUrl = (value: unknown): string =>
  typeof value === "string" ? value.trim() : trimmedString(asBlockRecord(value)?.url);

/**
 * A reference worth spelling out in fallback text: a URL with a scheme (https, gs, ...)
 * or a Files API name. Inline data: URIs and bare base64 payloads (which never contain
 * a `:`) are not references and are never echoed.
 */
function remoteReference(value: unknown): string {
  const ref = trimmedString(value);
  if (!ref || isDataUri(ref)) return "";
  return /^[a-z][a-z0-9+.-]*:/i.test(ref) || ref.startsWith("files/") ? ref : "";
}

/** First non-empty MIME among the block's own metadata, then the extra candidates. */
function firstMime(block: BlockRecord, ...candidates: unknown[]): string {
  for (const candidate of [block.mime_type, block.mimeType, ...candidates]) {
    const mime = trimmedString(candidate);
    if (mime) return mime;
  }
  return "";
}

const dataUriMime = (value: unknown): string => parseBase64DataUri(value)?.mimeType ?? "";

const withMime = (label: string, mime: string): string => (mime ? `${label} (${mime})` : label);

function describeImage(block: BlockRecord): string {
  const source = asBlockRecord(block.source);
  const url =
    nestedUrl(block.image_url) || trimmedString(block.image) || trimmedString(source?.url);
  const remote = remoteReference(url);
  if (remote) return `[Attached image: ${remote}]`;
  return `[${withMime("Attached image", firstMime(block, source?.media_type, dataUriMime(url)))}]`;
}

function describeAudio(block: BlockRecord): string {
  const inline = asBlockRecord(block.input_audio) ?? asBlockRecord(block.audio);
  const url = nestedUrl(block.audio_url);
  const mime = firstMime(block, asBlockRecord(block.audio_url)?.mime_type, dataUriMime(url));
  const remote = remoteReference(url);
  if (remote) return `[${withMime("Attached audio", mime)}: ${remote}]`;
  return `[${withMime("Attached audio", mime || trimmedString(inline?.format))}]`;
}

function describeFile(block: BlockRecord): string {
  const nested =
    asBlockRecord(block.type === "document" ? block.document : block.file) ??
    asBlockRecord(block.file ?? block.document) ??
    (block.type === "input_file" ? block : {});
  const source = asBlockRecord(nested.source) ?? asBlockRecord(block.source);
  const url = nested.file_url ?? nested.url ?? source?.url;
  const data = nested.file_data ?? nested.data ?? source?.data;
  const mime = firstMime(
    block,
    nested.mime_type,
    nested.mimeType,
    source?.media_type,
    dataUriMime(data),
    dataUriMime(url)
  );
  const remote = remoteReference(url);
  if (remote) return formatFileUrlFallback(remote, mime || undefined);
  const label =
    trimmedString(nested.filename) || trimmedString(nested.name) || trimmedString(nested.file_id);
  if (label) return `[${withMime("Attached file", mime)}: ${label}]`;
  return `[${withMime("Attached file", mime)}]`;
}

function describeVideo(block: BlockRecord): string {
  const url = nestedUrl(block.video_url);
  const remote = remoteReference(url);
  if (remote) return `[Attached video: ${remote}]`;
  return `[${withMime("Attached video", firstMime(block, dataUriMime(url)))}]`;
}

const MEDIA_DESCRIBERS = new Map<string, (block: BlockRecord) => string>([
  ["image_url", describeImage],
  ["image", describeImage],
  ["input_image", describeImage],
  ["input_audio", describeAudio],
  ["audio_url", describeAudio],
  ["audio", describeAudio],
  ["file", describeFile],
  ["document", describeFile],
  ["input_file", describeFile],
  ["video_url", describeVideo],
]);

/**
 * Concise readable stand-in for a media block a target role cannot carry (an assistant
 * image on OpenAI Chat, audio on OpenAI Responses, ...): `[Attached image: <url>]`,
 * `[Attached audio (audio/wav)]`, `[Attached file (application/pdf): a.pdf]`. MIME is read
 * before metadata is stripped; inline base64 payloads and data: URIs are never echoed.
 * Null when `block` is not a media block. Pure.
 */
export function describeMediaFallback(block: unknown): string | null {
  const record = asBlockRecord(block);
  if (!record || typeof record.type !== "string") return null;
  if (record.type === "file_url") return fileUrlFallbackText(record);
  const describe = MEDIA_DESCRIBERS.get(record.type);
  return describe ? describe(record) : null;
}

/** `describeMediaFallback`, else the block's own text, else a typed placeholder. Pure. */
export function describeUnsupportedBlockFallback(block: unknown): string {
  const media = describeMediaFallback(block);
  if (media !== null) return media;
  const record = asBlockRecord(block);
  if (typeof record?.text === "string" && record.text.length > 0) return record.text;
  return typeof record?.type === "string" && record.type
    ? `[Unsupported content block: ${record.type}]`
    : "[Unsupported content block]";
}
