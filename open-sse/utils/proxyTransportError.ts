// Extracted verbatim from proxyFetch.ts (frozen file-size baseline) so the
// payload-traffic seams (#16455) fit without growing the frozen file.

/**
 * Redact proxy URLs (and any bare `user:pass@host` credential tokens) from an
 * upstream transport-error message before it is surfaced. #10032 keeps the
 * underlying failure reason in the propagated error for diagnosability, but
 * the raw message can embed the full proxy URL — including userinfo
 * credentials — which must never bubble into response bodies (#9837, Hard
 * Rule #12).
 */
export function redactProxyDetailsInMessage(message: string): string {
  return message
    .replace(/\b(?:https?|socks[45][ah]?|socks):\/\/\S+/gi, "[redacted-proxy]")
    .replace(/\b[^\s:@/]+:[^\s@/]*@\S+/g, "[redacted-proxy]");
}

export function sanitizeTransportError(
  error: unknown,
  message: string,
  fallbackCode: string
): Error & { code: string; errorCode?: string; statusCode?: number } {
  const source = error && typeof error === "object" ? (error as Record<string, unknown>) : {};
  const sanitized = new Error(message) as Error & {
    code: string;
    errorCode?: string;
    statusCode?: number;
  };
  sanitized.code =
    typeof source.code === "string" && /^[A-Z0-9_:-]{1,64}$/.test(source.code)
      ? source.code
      : fallbackCode;
  if (typeof source.errorCode === "string" && /^[a-zA-Z0-9_:-]{1,64}$/.test(source.errorCode)) {
    sanitized.errorCode = source.errorCode;
  }
  if (typeof source.statusCode === "number" && Number.isFinite(source.statusCode)) {
    sanitized.statusCode = source.statusCode;
  }
  return sanitized;
}
