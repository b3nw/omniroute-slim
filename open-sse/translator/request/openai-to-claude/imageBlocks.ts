/**
 * Convert OpenAI-style image parts (including those nested in tool results)
 * into Claude Messages `image` blocks. User-message `image_url` already did
 * this; `role: "tool"` and nested `tool_result` content previously forwarded
 * the OpenAI shape unchanged, which Anthropic rejects with HTTP 400 (#9692).
 * Internal `file_url` blocks map to `document` / `image` / text the same way.
 */

import { isDataUri, normalizeBaseMimeType, parseBase64DataUri } from "../../helpers/dataUri.ts";
import {
  describeMediaFallback,
  formatFileUrlFallback,
  readFileUrlBlock,
  stripInternalContentBlockMetadata,
} from "../../helpers/internalContentMetadata.ts";

type ClaudeMediaSource =
  { type: "base64"; media_type: string; data: string } | { type: "url"; url: string };

type ClaudeImageBlock = { type: "image"; source: ClaudeMediaSource };
type ClaudeDocumentBlock = { type: "document"; source: ClaudeMediaSource; title?: string };
type ClaudeFileBlock = ClaudeImageBlock | ClaudeDocumentBlock | { type: "text"; text: string };

const isHttpUrl = (url: string): boolean => !isDataUri(url) && /^https?:\/\//i.test(url);

/**
 * A base64 data: URI → Claude base64 `document` (PDF) / `image` (image/*) block; null for
 * any other MIME type or a non-base64 / empty URI. media_type is the lowercase base MIME:
 * Anthropic rejects parameters and uppercase (MIME is case-insensitive).
 */
function base64ClaudeBlock(url: string): ClaudeImageBlock | ClaudeDocumentBlock | null {
  const parsed = parseBase64DataUri(url);
  if (!parsed) return null;
  const source = { type: "base64" as const, media_type: parsed.baseMime, data: parsed.data };
  if (parsed.baseMime === "application/pdf") return { type: "document", source };
  if (parsed.baseMime.startsWith("image/")) return { type: "image", source };
  return null;
}

/**
 * Map an internal `file_url` block (the /v1beta non-image `fileData` shape) to a Claude
 * block: an inline PDF / image data: URI → base64 `document` / `image`, an http(s) PDF →
 * URL `document`; any other MIME type, gs:// or Files API reference → a text fallback.
 * Returns null when the part is not a `file_url` block.
 */
export function fileUrlPartToClaudeBlock(part: Record<string, unknown>): ClaudeFileBlock | null {
  const info = readFileUrlBlock(part);
  if (!info) return null;
  const inline = base64ClaudeBlock(info.url);
  if (inline) return inline;
  if (isHttpUrl(info.url) && normalizeBaseMimeType(info.mime) === "application/pdf") {
    return { type: "document", source: { type: "url", url: info.url } };
  }
  return { type: "text", text: formatFileUrlFallback(info.url, info.mime) };
}

/**
 * Map an OpenAI Chat Completions `{ type: "file", file: { filename, file_data | data } }`
 * part: a base64 PDF / image data: URI → `document` (with `title`) / `image`, an http(s)
 * URL → URL `document`. Claude has no native video input, so any other file → null.
 */
export function filePartToClaudeBlock(part: Record<string, unknown>): ClaudeFileBlock | null {
  const file =
    part.file && typeof part.file === "object" ? (part.file as Record<string, unknown>) : {};
  const fileData = file.file_data || file.data;
  if (typeof fileData !== "string") return null;
  const title = typeof file.filename === "string" && file.filename ? { title: file.filename } : {};
  const inline = base64ClaudeBlock(fileData);
  if (inline) return inline.type === "document" ? { ...inline, ...title } : inline;
  if (isHttpUrl(fileData)) {
    return { type: "document", source: { type: "url", url: fileData }, ...title };
  }
  return null;
}

const CLAUDE_DOCUMENT_SOURCE_TYPES = new Set(["base64", "url", "text", "content", "file"]);

/**
 * A Claude-native `{ type: "document", source }` block (already valid Anthropic input),
 * minus internal metadata; null for anything else (e.g. a Gemini-style
 * `{ document: { url } }`, which callers degrade to text).
 */
export function claudeNativeDocument(
  part: Record<string, unknown>
): Record<string, unknown> | null {
  if (part.type !== "document") return null;
  const source = part.source;
  if (!source || typeof source !== "object" || Array.isArray(source)) return null;
  const sourceType = (source as { type?: unknown }).type;
  if (typeof sourceType !== "string" || !CLAUDE_DOCUMENT_SOURCE_TYPES.has(sourceType)) return null;
  return stripInternalContentBlockMetadata(part);
}

export function extractOpenAiImageUrl(imageUrl: unknown): string {
  if (typeof imageUrl === "string") return imageUrl;
  if (imageUrl && typeof imageUrl === "object" && !Array.isArray(imageUrl)) {
    const url = (imageUrl as { url?: unknown }).url;
    if (typeof url === "string") return url;
  }
  return "";
}

export function urlToClaudeImageBlock(url: string): ClaudeImageBlock | null {
  if (typeof url !== "string") return null;
  const trimmed = url.trim();
  if (!trimmed) return null;
  const parsed = parseBase64DataUri(trimmed);
  if (parsed) {
    // MIME types are case-insensitive, but Anthropic only accepts lowercase media_type.
    return {
      type: "image",
      source: { type: "base64", media_type: parsed.baseMime, data: parsed.data },
    };
  }
  // A non-base64 / empty data: URI is never a fetchable image URL.
  if (isDataUri(trimmed)) return null;
  return { type: "image", source: { type: "url", url: trimmed } };
}

/**
 * Map one OpenAI / AI-SDK image-shaped part to a Claude image block.
 * Returns null when the part is not an image (caller should keep it as-is).
 */
export function openAiImagePartToClaudeBlock(
  part: Record<string, unknown>
): ClaudeImageBlock | null {
  const type = part.type;
  if (type === "image_url") {
    return urlToClaudeImageBlock(extractOpenAiImageUrl(part.image_url));
  }
  if (type === "image") {
    if (part.source && typeof part.source === "object" && !Array.isArray(part.source)) {
      return { type: "image", source: part.source as ClaudeImageBlock["source"] };
    }
    if (typeof part.image === "string") {
      return urlToClaudeImageBlock(part.image);
    }
  }
  return null;
}

/**
 * Walk a tool_result content value and rewrite OpenAI `image_url` (and AI-SDK
 * `image`) parts to Claude `image` blocks, `file` / `file_url` PDFs and images to
 * `document` / `image`, and every other media block (audio, `document`, unsupported
 * files) to readable text. Internal metadata is stripped from surviving blocks.
 * Nested `tool_result` arrays recurse. Non-array content (plain strings) is unchanged.
 */
export function normalizeToolResultImages(content: unknown): unknown {
  if (!Array.isArray(content)) return content;
  return content.map((block) => {
    if (!block || typeof block !== "object" || Array.isArray(block)) return block;
    const rec = block as Record<string, unknown>;
    const image = openAiImagePartToClaudeBlock(rec);
    if (image) return image;
    const file = rec.type === "file_url" ? fileUrlPartToClaudeBlock(rec) : null;
    if (file) return file;
    const inlineFile = rec.type === "file" ? filePartToClaudeBlock(rec) : null;
    if (inlineFile) return inlineFile;
    const nativeDocument = claudeNativeDocument(rec);
    if (nativeDocument) return nativeDocument;
    const mediaText = describeMediaFallback(rec);
    if (mediaText !== null) return { type: "text", text: mediaText };
    if (rec.type === "tool_result" && Array.isArray(rec.content)) {
      return {
        ...stripInternalContentBlockMetadata(rec),
        content: normalizeToolResultImages(rec.content),
      };
    }
    return stripInternalContentBlockMetadata(rec);
  });
}
