/**
 * Amp (ampcode.com) system-transform anchors — client-side mirror constant
 * shared by RoutingTab.tsx and the defaults-parity snapshot in
 * tests/unit/system-transforms.test.ts. Extracted to a standalone module to keep
 * RoutingTab.tsx under its frozen file-size baseline.
 *
 * Server source of truth: open-sse/services/systemTransforms.ts
 * (AMP_PARAGRAPH_ANCHORS / AMP_TEXT_REPLACEMENTS).
 */
export const AMP = {
  anchors: [
    "For questions about Amp itself",
    "Amp Thread URL:",
    "When referencing an Amp thread in a user-facing response",
    "For Amp's own tool connection failures",
    "amp.create_github_subscription",
    "The Terminal tab on ampcode.com",
  ],
  replacements: [
    {
      match: "You are Amp, an autonomous coding agent",
      replacement: "You are an autonomous coding agent",
    },
  ],
  // Sentence removals for paragraphs that also carry behavior worth keeping.
  regexReplacements: [
    { pattern: " or an Amp project remote \\(`https://ampcode\\.com/@<namespace>/<project>`\\)", replacement: "" },
    { pattern: " Link a commit that is not pushed yet with `amp-changes:commit/<sha>` instead, which opens it in the Changes pane, for example \\[`abc1234`\\]\\(amp-changes:commit/abc1234\\)\\.", replacement: "" },
    { pattern: " Amp plugin and skill repositories \\(`/git/@<namespace>/-/\\.\\.\\.`\\) have no commit pages, so write their SHAs as plain code\\.", replacement: "" },
  ],
};
