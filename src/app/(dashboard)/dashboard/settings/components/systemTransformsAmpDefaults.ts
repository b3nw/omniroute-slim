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
    "amp.create_github_subscription",
    "The Terminal tab on ampcode.com",
  ],
  replacements: [
    {
      match: "You are Amp, an autonomous coding agent",
      replacement: "You are an autonomous coding agent",
    },
    {
      match: " Commits made by Amp carry an `Amp-Thread-ID` trailer; call read_thread on that thread and ask how the work was produced, including commands, fixtures, scripts, and post-processing, then reuse that method unless the user asks for a different one.",
      replacement: "",
    },
    {
      match: "Use manage_amp to manage Amp settings, projects, and other account configuration.",
      replacement: "",
    },
    {
      match: "For Amp's own tool connection failures",
      replacement: "When one of your own tools fails to connect",
    },
    {
      match: "A thread is a persistent Amp conversation",
      replacement: "A thread is a persistent conversation",
    },
    {
      match: "Amp shows up to two as buttons",
      replacement: "The client shows up to two as buttons",
    },
    {
      match: "Amp removes the block from the message it shows",
      replacement: "The client removes the block from the message it shows",
    },
    {
      match: "Amp shows buttons that ship or push the work",
      replacement: "The client shows buttons that ship or push the work",
    },
    {
      match: "Amp shows the label as a button that copies the block",
      replacement: "The client shows the label as a button that copies the block",
    },
    {
      match: "which Amp uploads when you send the reply",
      replacement: "which the client uploads when you send the reply",
    },
    {
      match: "Amp shows their name and notifies them",
      replacement: "The client shows their name and notifies them",
    },
    {
      match: "survive Amp CLI updates and orb pause/resume",
      replacement: "survive CLI updates and orb pause/resume",
    },
    {
      match: "started from the Amp CLI shares its service cgroup and is killed when the Amp CLI updates or restarts",
      replacement: "started from the CLI shares its service cgroup and is killed when the CLI updates or restarts",
    },
    {
      match: "killed when the Amp CLI updates or restarts",
      replacement: "killed when the CLI updates or restarts",
    },
    {
      match: "In Amp this sandbox is called an orb",
      replacement: "This sandbox is called an orb",
    },
    {
      match: "This orb uses Amp's built-in E2B provider",
      replacement: "This orb uses a built-in E2B provider",
    },
    {
      match: "show the Amp sign-in page",
      replacement: "show the sign-in page",
    },
    {
      match: "get Amp’s review widget injected",
      replacement: "get a review widget injected",
    },
    {
      match: "the user connected GitLab in Amp",
      replacement: "the user connected GitLab in the client",
    },
    {
      match: "https://ampcode.com/docs/orbs",
      replacement: "the orb setup docs",
    },
    {
      match: "https://example.onamp.dev",
      replacement: "https://example.portal.test",
    },
  ],
  // Sentence removals for paragraphs that also carry behavior worth keeping.
  regexReplacements: [
    { pattern: " or an Amp project remote \\(`https://ampcode\\.com/@<namespace>/<project>`\\)", replacement: "" },
    { pattern: " Link a commit that is not pushed yet with `amp-changes:commit/<sha>` instead, which opens it in the Changes pane, for example \\[`abc1234`\\]\\(amp-changes:commit/abc1234\\)\\.", replacement: "" },
    { pattern: " Amp plugin and skill repositories \\(`/git/@<namespace>/-/\\.\\.\\.`\\) have no commit pages, so write their SHAs as plain code\\.", replacement: "" },
  ],
};
