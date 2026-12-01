/**
 * RFC 2397 `data:` URI parsing shared by every translator and request consumer.
 *
 * Headers may carry MIME parameters (`audio/pcm;rate=16000`, `text/plain; charset=utf-8`),
 * dotted vendor subtypes, quoted parameter values containing commas
 * (`name="a,b.txt"`) and any letter case (`DATA:IMAGE/PNG;BASE64,`). The header is
 * scanned linearly and the payload is sliced, never matched by a regex, so a multi-MB
 * base64 payload costs O(header length) to split.
 *
 * Leaf module: no imports, so any helper can depend on it without creating a cycle.
 */

export interface ParsedDataUri {
  /** Full trimmed MIME with parameters, verbatim (`""` when the header names no type). */
  mimeType: string;
  /** Lowercase MIME without parameters (`audio/pcm`). */
  baseMime: string;
  /** Payload after the first unquoted comma, verbatim. */
  data: string;
  isBase64: boolean;
}

const DATA_SCHEME_RE = /^data:/i;
const BASE64_SUFFIX_RE = /;\s*base64\s*$/i;

/** `"Application/JSON; charset=utf-8"` → `"application/json"` ("" when not a string). */
export function normalizeBaseMimeType(mime: unknown): string {
  return typeof mime === "string" ? mime.split(";")[0].trim().toLowerCase() : "";
}

/** True for a `data:` URI (any case, leading whitespace ignored). */
export function isDataUri(value: unknown): boolean {
  return typeof value === "string" && DATA_SCHEME_RE.test(value.trimStart());
}

/** Index of the header/payload comma: the first one outside a quoted parameter value. */
function findHeaderComma(uri: string): number {
  let quoted = false;
  for (let i = 5; i < uri.length; i++) {
    const ch = uri[i];
    if (quoted) {
      if (ch === "\\") i++;
      else if (ch === '"') quoted = false;
    } else if (ch === '"') {
      quoted = true;
    } else if (ch === ",") {
      return i;
    }
  }
  // Unclosed quote: fall back to the first comma.
  return uri.indexOf(",", 5);
}

/** Parse any `data:` URI; null when `value` is not one or has no payload separator. */
export function parseDataUri(value: unknown): ParsedDataUri | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trimStart();
  if (!DATA_SCHEME_RE.test(trimmed)) return null;
  const commaIdx = findHeaderComma(trimmed);
  if (commaIdx === -1) return null;
  const rawHeader = trimmed.slice(5, commaIdx);
  const isBase64 = BASE64_SUFFIX_RE.test(rawHeader);
  const rawMime = (isBase64 ? rawHeader.replace(BASE64_SUFFIX_RE, "") : rawHeader).trim();
  const baseMime = normalizeBaseMimeType(rawMime);
  // `data:;charset=utf-8;base64,` names no type: never emit a leading-semicolon MIME.
  const mimeType = baseMime ? rawMime : "";
  return { mimeType, baseMime, data: trimmed.slice(commaIdx + 1), isBase64 };
}

/** A base64 `data:` URI with a MIME type and a non-empty payload; null otherwise. */
export function parseBase64DataUri(value: unknown): ParsedDataUri | null {
  const parsed = parseDataUri(value);
  return parsed && parsed.isBase64 && parsed.baseMime.length > 0 && parsed.data.trim().length > 0
    ? parsed
    : null;
}

/** The payload of a `data:` URI; any other string is returned unchanged. */
export function stripDataUriPrefix(value: string): string {
  const parsed = parseDataUri(value);
  return parsed ? parsed.data : value;
}
