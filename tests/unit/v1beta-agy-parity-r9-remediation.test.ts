// /v1beta (agy / @google/genai) parity — Round 9 review remediation regressions:
//   - R9-P2-1: every translator / consumer parses RFC 2397 data: URIs through one shared
//     pure helper (open-sse/translator/helpers/dataUri.ts). Parameterized MIME types
//     (`audio/pcm;rate=16000`, `text/plain; charset=utf-8`), dotted vendor subtypes,
//     quoted parameters with commas, uppercase `DATA:` / `;BASE64` and whitespace around
//     `;base64` keep their full MIME and yield the raw base64 payload — never the literal
//     `data:...` URI — on Gemini, Antigravity and gemini-cli; Claude (translator and the
//     CC-compatible bridge), OpenAI Responses, Kiro and Bedrock get valid base64 blocks,
//     and a non-base64 / empty data: URI is rejected instead of becoming a URL source.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-v1beta-agy-r9-"));

const { convertGeminiToInternal } =
  await import("../../src/app/api/v1beta/models/[...path]/convertGeminiToInternal.ts");
const { translateChatRequestToGeminiCli, parseContentParts } =
  await import("../../open-sse/translator/request/geminiCli.ts");
const { translateRequest } = await import("../../open-sse/translator/index.ts");
const { FORMATS } = await import("../../open-sse/translator/formats.ts");
const openaiHelper = await import("../../open-sse/translator/helpers/openaiHelper.ts");
const internalMeta = await import("../../open-sse/translator/helpers/internalContentMetadata.ts");
const hints = await import("../../open-sse/translator/helpers/geminiV1betaHints.ts");
const { convertOpenAIContentToParts } =
  await import("../../open-sse/translator/helpers/geminiHelper.ts");
const imageBlocks =
  await import("../../open-sse/translator/request/openai-to-claude/imageBlocks.ts");
const { convertOpenAiMediaBlock, collectClaudeMediaBlocks } =
  await import("../../open-sse/services/ccOpenAiMediaBlocks.ts");
const { openAIToBedrockConverse } = await import("../../open-sse/executors/bedrock.ts");

// The shared data: URI helper is new in this round; a missing module fails only its tests.
let dataUri: Record<string, unknown> = {};
try {
  dataUri = await import("../../open-sse/translator/helpers/dataUri.ts");
} catch {
  dataUri = {};
}

// Loosely-typed view of translated payloads for deep assertions.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>;
type Fn = (...args: unknown[]) => unknown;

/** Resolve an export lazily so a missing one fails the individual test, not the file. */
function exported(mod: Record<string, unknown>, name: string): Fn {
  const fn = mod[name];
  assert.equal(typeof fn, "function", `exports ${name}`);
  return fn as Fn;
}

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

const DATA = "QUJDRA==";
const LEAKED_KEYS = new Set([
  "mime_type",
  "mimeType",
  "thoughtSignature",
  "thought_signature",
  "reasoning_signature",
]);

function findLeakedInternalKeys(payload: unknown, at = "$", found: string[] = []): string[] {
  if (Array.isArray(payload)) {
    payload.forEach((item, i) => findLeakedInternalKeys(item, `${at}[${i}]`, found));
  } else if (payload && typeof payload === "object") {
    for (const [key, value] of Object.entries(payload)) {
      if (LEAKED_KEYS.has(key) || key.startsWith("_omniroute")) found.push(`${at}.${key}`);
      findLeakedInternalKeys(value, `${at}.${key}`, found);
    }
  }
  return found;
}

/** Every nested object in `payload` matching `predicate` (depth-first). */
function collect(payload: unknown, predicate: (node: Json) => boolean, out: Json[] = []): Json[] {
  if (Array.isArray(payload)) payload.forEach((item) => collect(item, predicate, out));
  else if (payload && typeof payload === "object") {
    if (predicate(payload as Json)) out.push(payload as Json);
    for (const value of Object.values(payload)) collect(value, predicate, out);
  }
  return out;
}

const inlineParts = (payload: unknown): Json[] =>
  collect(payload, (n) => !!n.inlineData).map((n) => n.inlineData);

/** No string anywhere in `payload` is a data: URI (raw payloads only). */
function dataUriStrings(payload: unknown): string[] {
  const found: string[] = [];
  const walk = (value: unknown) => {
    if (typeof value === "string") {
      if (/^\s*data:/i.test(value)) found.push(value.slice(0, 48));
    } else if (Array.isArray(value)) value.forEach(walk);
    else if (value && typeof value === "object") Object.values(value).forEach(walk);
  };
  walk(payload);
  return found;
}

/** Claude-style URL sources pointing at a data: URI (always invalid upstream). */
const dataUrlSources = (payload: unknown): Json[] =>
  collect(payload, (n) => n.type === "url" && typeof n.url === "string" && /^data:/i.test(n.url));

function ingress(body: Json, model = "openai/gpt-4o"): Json {
  return convertGeminiToInternal(body as never, model, false) as Json;
}

function egress(target: string, model: string, body: Json): Json {
  return translateRequest(FORMATS.OPENAI, target, model, structuredClone(body), false, {
    projectId: "p",
  }) as Json;
}

function cli(model: string, body: Json): Json {
  return (translateChatRequestToGeminiCli({ ...structuredClone(body), model }) as Json).body
    .request;
}

const user = (...parts: Json[]): Json => ({ role: "user", parts });
const userMsg = (...content: Json[]): Json => ({
  model: "x",
  messages: [{ role: "user", content }],
});
const gemini = (item: Json): Json[] => convertOpenAIContentToParts([item]) as Json[];
const geminiCli = (item: Json): Json[] => parseContentParts([item]) as Json[];

const PNG_PARAM = `data:image/png;charset=binary;base64,${DATA}`;
const PNG_UPPER = `DATA:IMAGE/PNG;BASE64,${DATA}`;
const PNG_QUOTED = `data:image/png; name="a,b.png";base64,${DATA}`;
const PDF_PARAM = `data:application/pdf; version=1.7;base64,${DATA}`;
const PDF_QUOTED = `data:application/pdf; name="a,b.pdf";base64,${DATA}`;
const TEXT_PLAIN = "data:text/plain,hello";
const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

/** Native `inlineData` MIME types the /v1beta ingress must carry verbatim (trimmed). */
const NATIVE_MIMES = [
  "audio/pcm;rate=16000",
  "audio/L16;rate=16000;channels=1",
  "text/plain; charset=utf-8",
  "application/pdf; name=doc.pdf",
  'text/plain; name="a,b.txt"',
  DOCX,
  "image/png;charset=binary",
  "  image/png; charset=binary  ",
  "audio/wav;rate=16000",
];

// ---------------------------------------------------------------------------
// R9-P2-1: dataUri.ts — pure RFC 2397 parser
// ---------------------------------------------------------------------------

test("R9 dataUri.ts: parameterized, dotted and quoted MIME types keep the full MIME + raw data", () => {
  const parse = exported(dataUri, "parseDataUri");
  const cases: Array<[string, string, string]> = [
    ["audio/pcm;rate=16000", "audio/pcm;rate=16000", "audio/pcm"],
    ["audio/L16;rate=16000;channels=1", "audio/L16;rate=16000;channels=1", "audio/l16"],
    ["text/plain; charset=utf-8", "text/plain; charset=utf-8", "text/plain"],
    ["application/pdf; name=doc.pdf", "application/pdf; name=doc.pdf", "application/pdf"],
    [DOCX, DOCX, DOCX],
    ['text/plain; name="a,b.txt"', 'text/plain; name="a,b.txt"', "text/plain"],
    ['text/plain; name="a\\"b,c.txt"', 'text/plain; name="a\\"b,c.txt"', "text/plain"],
  ];
  for (const [header, mimeType, baseMime] of cases) {
    assert.deepEqual(
      parse(`data:${header};base64,${DATA}`),
      { mimeType, baseMime, data: DATA, isBase64: true },
      header
    );
  }
});

test("R9 dataUri.ts: unclosed quote, uppercase, whitespace and leading-space inputs", () => {
  const parse = exported(dataUri, "parseDataUri");
  assert.deepEqual(parse(`data:text/plain;name="unclosed;base64,${DATA}`), {
    mimeType: 'text/plain;name="unclosed',
    baseMime: "text/plain",
    data: DATA,
    isBase64: true,
  });
  assert.deepEqual(parse(`DATA:AUDIO/PCM;RATE=16000;BASE64,${DATA}`), {
    mimeType: "AUDIO/PCM;RATE=16000",
    baseMime: "audio/pcm",
    data: DATA,
    isBase64: true,
  });
  assert.deepEqual(parse(`data:image/png ; Base64 ,${DATA}`), {
    mimeType: "image/png",
    baseMime: "image/png",
    data: DATA,
    isBase64: true,
  });
  assert.deepEqual(parse(`  data:image/png;base64,${DATA}`), {
    mimeType: "image/png",
    baseMime: "image/png",
    data: DATA,
    isBase64: true,
  });
});

test("R9 dataUri.ts: empty / parameter-only MIME, non-base64 and invalid inputs", () => {
  const parse = exported(dataUri, "parseDataUri");
  const empty = { mimeType: "", baseMime: "", data: DATA, isBase64: true };
  assert.deepEqual(parse(`data:;base64,${DATA}`), empty);
  assert.deepEqual(parse(`data:;charset=utf-8;base64,${DATA}`), empty);
  assert.deepEqual(parse(TEXT_PLAIN), {
    mimeType: "text/plain",
    baseMime: "text/plain",
    data: "hello",
    isBase64: false,
  });
  assert.deepEqual(parse("data:text/plain;x=base64,abc"), {
    mimeType: "text/plain;x=base64",
    baseMime: "text/plain",
    data: "abc",
    isBase64: false,
  });
  for (const bad of ["data:image/png;base64", "https://example.com/a.png", "", 42, null, {}]) {
    assert.equal(parse(bad), null, String(bad));
  }
});

test("R9 dataUri.ts: parseBase64DataUri is strict; stripDataUriPrefix / isDataUri / base MIME", () => {
  const strict = exported(dataUri, "parseBase64DataUri");
  const strip = exported(dataUri, "stripDataUriPrefix");
  const isData = exported(dataUri, "isDataUri");
  const base = exported(dataUri, "normalizeBaseMimeType");
  assert.deepEqual(strict(PNG_PARAM), {
    mimeType: "image/png;charset=binary",
    baseMime: "image/png",
    data: DATA,
    isBase64: true,
  });
  for (const bad of [
    TEXT_PLAIN,
    "data:image/png;base64,",
    "data:image/png;base64,   ",
    `data:;base64,${DATA}`,
    "data:image/png;base64",
    "https://example.com/a.png",
    undefined,
  ]) {
    assert.equal(strict(bad), null, String(bad));
  }
  assert.equal(strip(DATA), DATA);
  assert.equal(strip(`data:audio/pcm;rate=16000;base64,${DATA}`), DATA);
  assert.equal(strip(PNG_UPPER), DATA);
  assert.equal(strip("https://example.com/a.png"), "https://example.com/a.png");
  assert.equal(isData("  DATA:image/png;base64,x"), true);
  assert.equal(isData("https://example.com"), false);
  assert.equal(isData(7), false);
  assert.equal(base(" Application/JSON; charset=utf-8 "), "application/json");
  assert.equal(base(undefined), "");
});

test("R9 dataUri.ts: internalContentMetadata / geminiV1betaHints re-export the shared helpers", () => {
  assert.equal(internalMeta.isDataUri, exported(dataUri, "isDataUri"));
  assert.equal(hints.normalizeBaseMimeType, exported(dataUri, "normalizeBaseMimeType"));
});

test("R9 dataUri.ts: a 1 MB base64 payload parses linearly (no regex backtracking)", () => {
  const parse = exported(dataUri, "parseDataUri");
  const strict = exported(dataUri, "parseBase64DataUri");
  const payload = "A".repeat(1024 * 1024);
  const start = performance.now();
  for (let i = 0; i < 20; i++) {
    const parsed = parse(`data:audio/pcm;rate=16000;base64,${payload}`) as Json;
    assert.equal(parsed.data.length, payload.length);
    assert.ok(strict(`data:image/png;base64,${payload}`));
    // A comma-free payload with an unclosed quote still terminates quickly.
    assert.equal(parse(`data:text/plain;name="${payload}`), null);
  }
  const elapsed = performance.now() - start;
  assert.ok(elapsed < 2000, `20 x 1 MB parses took ${elapsed.toFixed(0)}ms`);
});

// ---------------------------------------------------------------------------
// R9-P2-1: /v1beta ingress → Gemini / Antigravity / gemini-cli (end to end)
// ---------------------------------------------------------------------------

for (const mime of NATIVE_MIMES) {
  test(`R9 ingress → Gemini / Antigravity / gemini-cli keep inlineData (${mime.trim()})`, () => {
    const body = ingress({
      contents: [user({ text: "see" }, { inlineData: { mimeType: mime, data: DATA } })],
    });
    const expected = [{ mimeType: mime.trim(), data: DATA }];
    for (const [label, out] of [
      ["gemini", egress(FORMATS.GEMINI, "gemini-2.5-pro", body)],
      ["antigravity", egress(FORMATS.ANTIGRAVITY, "gemini-3.1-pro", body)],
      ["gemini-cli", cli("gemini-2.5-pro", body)],
    ] as const) {
      assert.deepEqual(inlineParts(out), expected, `${label}: ${mime}`);
      assert.deepEqual(dataUriStrings(inlineParts(out)), [], `${label}: raw base64 only`);
    }
  });
}

test("R9 ingress: MIME is trimmed consistently on inlineData and fileData", () => {
  const body = ingress({
    contents: [
      user(
        { inlineData: { mimeType: "  image/png; charset=binary  ", data: DATA } },
        { inlineData: { mimeType: "   ", data: DATA } },
        { fileData: { mimeType: "  image/png ", fileUri: "https://example.com/a.png" } },
        { fileData: { mimeType: " application/pdf ", fileUri: "gs://b/doc.pdf" } }
      ),
    ],
  });
  assert.deepEqual(body.messages[0].content, [
    { type: "image_url", image_url: { url: `data:image/png; charset=binary;base64,${DATA}` } },
    {
      type: "file",
      file: { file_data: `data:application/octet-stream;base64,${DATA}` },
      mime_type: "application/octet-stream",
    },
    {
      type: "image_url",
      image_url: { url: "https://example.com/a.png" },
      mime_type: "image/png",
    },
    { type: "file_url", file_url: { url: "gs://b/doc.pdf" }, mime_type: "application/pdf" },
  ]);
});

// ---------------------------------------------------------------------------
// R9-P2-1: geminiHelper.ts — all six data: URI sites (Gemini + Antigravity egress)
// ---------------------------------------------------------------------------

test("R9 geminiHelper input_audio: data: prefix stripped for any header, MIME precedence kept", () => {
  for (const uri of [`data:audio/pcm;rate=16000;base64,${DATA}`, `DATA:AUDIO/WAV;BASE64,${DATA}`]) {
    assert.deepEqual(gemini({ type: "input_audio", input_audio: { data: uri, format: "wav" } }), [
      { inlineData: { mimeType: "audio/wav", data: DATA } },
    ]);
  }
  // Regression control (#912): format mp3 → audio/mpeg, caller MIME still wins.
  assert.deepEqual(
    gemini({
      type: "input_audio",
      input_audio: { data: `data:audio/mp3;base64,${DATA}`, format: "mp3" },
    }),
    [{ inlineData: { mimeType: "audio/mpeg", data: DATA } }]
  );
  assert.deepEqual(
    gemini({
      type: "input_audio",
      input_audio: { data: DATA, format: "wav" },
      mime_type: "audio/x-wav",
    }),
    [{ inlineData: { mimeType: "audio/x-wav", data: DATA } }]
  );
});

test("R9 geminiHelper audio_url: parameterized, uppercase and empty-MIME data URIs", () => {
  const audioUrl = (url: string, extra: Json = {}) =>
    gemini({ type: "audio_url", audio_url: { url }, ...extra });
  assert.deepEqual(audioUrl(`data:audio/pcm;rate=16000;base64,${DATA}`), [
    { inlineData: { mimeType: "audio/pcm;rate=16000", data: DATA } },
  ]);
  assert.deepEqual(audioUrl(`DATA:AUDIO/PCM;RATE=16000;BASE64,${DATA}`), [
    { inlineData: { mimeType: "AUDIO/PCM;RATE=16000", data: DATA } },
  ]);
  assert.deepEqual(audioUrl(`data:;base64,${DATA}`, { mime_type: "audio/ogg" }), [
    { inlineData: { mimeType: "audio/ogg", data: DATA } },
  ]);
  assert.deepEqual(audioUrl(`data:;base64,${DATA}`), [
    { inlineData: { mimeType: "audio/wav", data: DATA } },
  ]);
});

test("R9 geminiHelper native inline_data / inlineData: data: prefix stripped, full MIME kept", () => {
  assert.deepEqual(
    gemini({
      inline_data: {
        mime_type: "application/pdf",
        data: `data:application/pdf; name=doc.pdf;base64,${DATA}`,
      },
    }),
    [{ inlineData: { mimeType: "application/pdf; name=doc.pdf", data: DATA } }]
  );
  assert.deepEqual(
    gemini({ inlineData: { mimeType: "audio/L16;rate=16000", data: `data:;base64,${DATA}` } }),
    [{ inlineData: { mimeType: "audio/L16;rate=16000", data: DATA } }]
  );
  assert.deepEqual(gemini({ inlineData: { mimeType: "text/csv", data: DATA } }), [
    { inlineData: { mimeType: "text/csv", data: DATA } },
  ]);
});

test("R9 geminiHelper Claude source base64: data: prefix stripped, full MIME kept", () => {
  assert.deepEqual(
    gemini({
      type: "document",
      source: {
        type: "base64",
        media_type: "text/plain",
        data: `data:text/plain; charset=utf-8;base64,${DATA}`,
      },
    }),
    [{ inlineData: { mimeType: "text/plain; charset=utf-8", data: DATA } }]
  );
  assert.deepEqual(
    gemini({ type: "image", source: { type: "base64", media_type: "image/webp", data: DATA } }),
    [{ inlineData: { mimeType: "image/webp", data: DATA } }]
  );
});

test("R9 geminiHelper file / input_file / document: dotted, quoted, uppercase and empty MIME", () => {
  const cases: Array<[Json, Json]> = [
    [
      { type: "file", file: { file_data: `data:${DOCX};base64,${DATA}` } },
      { mimeType: DOCX, data: DATA },
    ],
    [
      { type: "file", file: { file_data: `data:text/plain; name="a,b.txt";base64,${DATA}` } },
      { mimeType: 'text/plain; name="a,b.txt"', data: DATA },
    ],
    [
      { type: "file", file: { file_data: `DATA:AUDIO/PCM;RATE=16000;BASE64,${DATA}` } },
      { mimeType: "AUDIO/PCM;RATE=16000", data: DATA },
    ],
    [
      { type: "file", file: { file_data: `data:;base64,${DATA}` }, mime_type: "audio/pcm" },
      { mimeType: "audio/pcm", data: DATA },
    ],
    [
      { type: "input_file", file_data: `data:application/pdf; name=doc.pdf;base64,${DATA}` },
      { mimeType: "application/pdf; name=doc.pdf", data: DATA },
    ],
    [
      {
        type: "document",
        document: { data: `data:audio/L16;rate=16000;channels=1;base64,${DATA}` },
      },
      { mimeType: "audio/L16;rate=16000;channels=1", data: DATA },
    ],
    [
      { type: "file", file: { file_data: DATA }, mime_type: "video/mp4" },
      { mimeType: "video/mp4", data: DATA },
    ],
  ];
  for (const [item, inlineData] of cases) {
    assert.deepEqual(gemini(item), [{ inlineData }], JSON.stringify(item));
  }
});

test("R9 geminiHelper file: an uppercase HTTPS:// URL is never embedded as inline data", () => {
  for (const url of ["HTTPS://example.com/a.pdf", "Http://example.com/a.pdf"]) {
    const parts = gemini({ type: "file", file: { file_data: url } });
    assert.deepEqual(parts, gemini({ type: "file", file: { file_data: url.toLowerCase() } }));
    assert.deepEqual(inlineParts(parts), [], url);
  }
});

test("R9 geminiHelper image_url / file_url / image: parameterized, quoted, uppercase, empty MIME", () => {
  const cases: Array<[Json, Json]> = [
    [
      { type: "image_url", image_url: { url: PNG_PARAM } },
      { mimeType: "image/png;charset=binary", data: DATA },
    ],
    [
      { type: "image_url", image_url: { url: PNG_UPPER } },
      { mimeType: "IMAGE/PNG", data: DATA },
    ],
    [
      { type: "image", image: PNG_QUOTED },
      { mimeType: 'image/png; name="a,b.png"', data: DATA },
    ],
    [
      { type: "file_url", file_url: { url: PDF_QUOTED } },
      { mimeType: 'application/pdf; name="a,b.pdf"', data: DATA },
    ],
    [
      { type: "input_file", file_url: `data:${DOCX};base64,${DATA}` },
      { mimeType: DOCX, data: DATA },
    ],
    [
      { type: "image_url", image_url: { url: `data:;base64,${DATA}` }, mime_type: "image/webp" },
      { mimeType: "image/webp", data: DATA },
    ],
    [
      { type: "image_url", image_url: { url: `data:;base64,${DATA}` } },
      { mimeType: "image/png", data: DATA },
    ],
  ];
  for (const [item, inlineData] of cases) {
    assert.deepEqual(gemini(item), [{ inlineData }], JSON.stringify(item));
  }
});

test("R9 Gemini / Antigravity egress: OpenAI-shaped parameterized media keep MIME + raw data", () => {
  const body = userMsg(
    { type: "text", text: "see" },
    { type: "image_url", image_url: { url: PNG_UPPER } },
    { type: "file", file: { file_data: PDF_QUOTED } },
    { type: "audio_url", audio_url: { url: `data:audio/pcm;rate=16000;base64,${DATA}` } }
  );
  const expected = [
    { mimeType: "IMAGE/PNG", data: DATA },
    { mimeType: 'application/pdf; name="a,b.pdf"', data: DATA },
    { mimeType: "audio/pcm;rate=16000", data: DATA },
  ];
  assert.deepEqual(inlineParts(egress(FORMATS.GEMINI, "gemini-2.5-pro", body)), expected);
  assert.deepEqual(inlineParts(egress(FORMATS.ANTIGRAVITY, "gemini-3.1-pro", body)), expected);
});

// ---------------------------------------------------------------------------
// R9-P2-1: gemini-cli (geminiCli/v1betaParity.ts)
// ---------------------------------------------------------------------------

test("R9 gemini-cli file / image_url / file_url: parameterized, quoted, uppercase, empty MIME", () => {
  const cases: Array<[Json, Json]> = [
    [
      { type: "file", file: { file_data: `data:audio/pcm;rate=16000;base64,${DATA}` } },
      { mimeType: "audio/pcm;rate=16000", data: DATA },
    ],
    [
      { type: "file", file: { file_data: `data:${DOCX};base64,${DATA}` } },
      { mimeType: DOCX, data: DATA },
    ],
    [
      { type: "file", file: { file_data: `data:;base64,${DATA}` }, mime_type: " audio/pcm " },
      { mimeType: "audio/pcm", data: DATA },
    ],
    [
      { type: "image_url", image_url: { url: PNG_UPPER } },
      { mimeType: "IMAGE/PNG", data: DATA },
    ],
    [
      { type: "image_url", image_url: { url: PNG_PARAM } },
      { mimeType: "image/png;charset=binary", data: DATA },
    ],
    [
      { type: "image_url", image_url: { url: `data:;base64,${DATA}` }, mime_type: "image/webp" },
      { mimeType: "image/webp", data: DATA },
    ],
    [
      { type: "file_url", file_url: { url: PDF_QUOTED } },
      { mimeType: 'application/pdf; name="a,b.pdf"', data: DATA },
    ],
    [
      { type: "file_url", file_url: { url: `data:text/plain; charset=utf-8;base64,${DATA}` } },
      { mimeType: "text/plain; charset=utf-8", data: DATA },
    ],
  ];
  for (const [item, inlineData] of cases) {
    assert.deepEqual(geminiCli(item), [{ inlineData }], JSON.stringify(item));
  }
});

test("R9 gemini-cli input_audio: data URI MIME wins, empty MIME falls back, params preserved", () => {
  const audio = (data: string, extra: Json = {}) =>
    geminiCli({ type: "input_audio", input_audio: { data, format: "wav" }, ...extra });
  assert.deepEqual(audio(`data:audio/pcm;rate=16000;base64,${DATA}`), [
    { inlineData: { mimeType: "audio/pcm;rate=16000", data: DATA } },
  ]);
  assert.deepEqual(audio(`data:;base64,${DATA}`, { mime_type: "audio/ogg" }), [
    { inlineData: { mimeType: "audio/ogg", data: DATA } },
  ]);
  assert.deepEqual(audio(`data:;base64,${DATA}`), [
    { inlineData: { mimeType: "audio/wav", data: DATA } },
  ]);
  assert.deepEqual(audio(`DATA:AUDIO/L16;RATE=16000;BASE64,${DATA}`), [
    { inlineData: { mimeType: "AUDIO/L16;RATE=16000", data: DATA } },
  ]);
  // Regression control (R5): the data URI's MIME beats the recorded mime_type.
  assert.deepEqual(audio(`data:audio/ogg;base64,${DATA}`, { mime_type: "audio/wav" }), [
    { inlineData: { mimeType: "audio/ogg", data: DATA } },
  ]);
});

test("R9 gemini-cli native inlineData: an accidental data: prefix is stripped", () => {
  assert.deepEqual(
    geminiCli({
      inlineData: {
        mimeType: "application/pdf",
        data: `data:application/pdf; name=doc.pdf;base64,${DATA}`,
      },
    }),
    [{ inlineData: { mimeType: "application/pdf; name=doc.pdf", data: DATA } }]
  );
  assert.deepEqual(
    geminiCli({ inline_data: { mime_type: "text/csv", data: `data:;base64,${DATA}` } }),
    [{ inlineData: { mimeType: "text/csv", data: DATA } }]
  );
  assert.deepEqual(geminiCli({ inlineData: { data: DATA } }), [
    { inlineData: { mimeType: "application/octet-stream", data: DATA } },
  ]);
});

// ---------------------------------------------------------------------------
// R9-P2-1: Claude (openai-to-claude + imageBlocks)
// ---------------------------------------------------------------------------

const claudeImage = (mediaType = "image/png") => ({
  type: "image",
  source: { type: "base64", media_type: mediaType, data: DATA },
});
const claudePdf = (title?: string) => ({
  type: "document",
  source: { type: "base64", media_type: "application/pdf", data: DATA },
  ...(title ? { title } : {}),
});

test("R9 Claude urlToClaudeImageBlock: parameterized / uppercase base64; invalid data: → null", () => {
  const toBlock = imageBlocks.urlToClaudeImageBlock as (url: string) => Json | null;
  assert.deepEqual(toBlock(PNG_PARAM), claudeImage());
  assert.deepEqual(toBlock(PNG_UPPER), claudeImage());
  assert.deepEqual(toBlock(PNG_QUOTED), claudeImage());
  for (const bad of [TEXT_PLAIN, "data:image/png;base64,", `data:;base64,${DATA}`]) {
    assert.equal(toBlock(bad), null, bad);
  }
  assert.deepEqual(toBlock(" https://example.com/a.png "), {
    type: "image",
    source: { type: "url", url: "https://example.com/a.png" },
  });
});

test("R9 Claude fileUrlPartToClaudeBlock: parameterized PDF / image data URIs, text fallback", () => {
  const toBlock = imageBlocks.fileUrlPartToClaudeBlock as (part: Json) => Json | null;
  const fileUrl = (url: string, mime?: string): Json => ({
    type: "file_url",
    file_url: { url },
    ...(mime ? { mime_type: mime } : {}),
  });
  assert.deepEqual(toBlock(fileUrl(PDF_PARAM, "application/pdf; version=1.7")), claudePdf());
  assert.deepEqual(toBlock(fileUrl(PDF_QUOTED)), claudePdf());
  assert.deepEqual(toBlock(fileUrl(PNG_UPPER, "IMAGE/PNG")), claudeImage());
  assert.deepEqual(toBlock(fileUrl(TEXT_PLAIN, "text/plain")), {
    type: "text",
    text: "[Attached file (text/plain)]",
  });
  assert.deepEqual(toBlock(fileUrl("HTTPS://example.com/doc.pdf", "Application/PDF; x=1")), {
    type: "document",
    source: { type: "url", url: "HTTPS://example.com/doc.pdf" },
  });
});

test("R9 Claude filePartToClaudeBlock: shared file-part mapping (pdf / image / url / null)", () => {
  const toBlock = exported(imageBlocks, "filePartToClaudeBlock");
  const file = (fields: Json): Json => ({ type: "file", file: fields });
  assert.deepEqual(toBlock(file({ filename: "a.pdf", file_data: PDF_PARAM })), claudePdf("a.pdf"));
  assert.deepEqual(toBlock(file({ data: PDF_QUOTED })), claudePdf());
  assert.deepEqual(toBlock(file({ file_data: PNG_UPPER })), claudeImage());
  assert.deepEqual(toBlock(file({ filename: "d.pdf", file_data: "HTTPS://example.com/d.pdf" })), {
    type: "document",
    source: { type: "url", url: "HTTPS://example.com/d.pdf" },
    title: "d.pdf",
  });
  assert.equal(toBlock(file({ file_data: TEXT_PLAIN })), null);
  assert.equal(toBlock(file({ file_data: `data:video/mp4;base64,${DATA}` })), null);
});

test("R9 Claude egress: image_url / image / file / file_url / tool_result emit base64 sources", () => {
  const out = egress(FORMATS.CLAUDE, "claude-sonnet-4-5", {
    model: "x",
    messages: [
      {
        role: "assistant",
        content: null,
        tool_calls: [{ id: "c1", type: "function", function: { name: "f", arguments: "{}" } }],
      },
      {
        role: "tool",
        tool_call_id: "c1",
        content: [
          { type: "text", text: "shot" },
          { type: "image_url", image_url: { url: PNG_PARAM } },
        ],
      },
      {
        role: "user",
        content: [
          { type: "text", text: "see" },
          { type: "image_url", image_url: { url: PNG_PARAM } },
          { type: "image", image: PNG_UPPER },
          { type: "file", file: { filename: "a.pdf", file_data: PDF_PARAM } },
          { type: "file", file: { file_data: PDF_QUOTED } },
          { type: "file_url", file_url: { url: PDF_PARAM }, mime_type: "application/pdf" },
          { type: "image_url", image_url: { url: TEXT_PLAIN } },
          { type: "file", file: { file_data: TEXT_PLAIN } },
        ],
      },
    ],
  });
  assert.deepEqual(dataUrlSources(out), [], "never a URL source on a data: URI");
  assert.deepEqual(findLeakedInternalKeys(out), []);
  const toolResult = collect(out, (n) => n.type === "tool_result")[0];
  assert.deepEqual(toolResult.content, [{ type: "text", text: "shot" }, claudeImage()]);
  const last = (out.messages as Json[]).at(-1) as Json;
  const media = (last.content as Json[]).filter((b) => b.type !== "tool_result");
  // The non-base64 text/plain file has no Claude block: it keeps a readable reference
  // (R13), while the non-base64 image_url is still never a URL source.
  assert.deepEqual(media, [
    { type: "text", text: "see" },
    claudeImage(),
    claudeImage(),
    claudePdf("a.pdf"),
    claudePdf(),
    claudePdf(),
    { type: "text", text: "[Attached file]" },
  ]);
});

test("R9 Claude normalizeToolResultImages: nested parameterized images; invalid data: never a URL", () => {
  const normalize = imageBlocks.normalizeToolResultImages as (content: unknown) => Json[];
  const out = normalize([
    { type: "image_url", image_url: { url: PNG_QUOTED } },
    { type: "tool_result", content: [{ type: "image", image: PNG_UPPER }] },
    { type: "image_url", image_url: { url: TEXT_PLAIN } },
  ]);
  assert.deepEqual(out[0], claudeImage());
  assert.deepEqual(out[1].content, [claudeImage()]);
  assert.deepEqual(dataUrlSources(out), []);
});

// ---------------------------------------------------------------------------
// R9-P2-1: Claude-Code-compatible bridge (ccOpenAiMediaBlocks)
// ---------------------------------------------------------------------------

test("R9 ccOpenAiMediaBlocks: parameterized / uppercase / quoted data URIs → base64 blocks", () => {
  const convert = convertOpenAiMediaBlock as (record: Json) => Json | null;
  assert.deepEqual(convert({ type: "image_url", image_url: { url: PNG_PARAM } }), claudeImage());
  assert.deepEqual(convert({ type: "image_url", image_url: PNG_UPPER }), claudeImage());
  assert.deepEqual(convert({ type: "image", image: PNG_QUOTED }), claudeImage());
  assert.deepEqual(
    convert({ type: "file", file: { filename: "a.pdf", file_data: PDF_PARAM } }),
    claudePdf("a.pdf")
  );
  assert.deepEqual(convert({ type: "file", file: { data: PDF_QUOTED } }), claudePdf());
  assert.deepEqual(convert({ type: "file", file: { file_data: PNG_UPPER } }), claudeImage());
});

test("R9 ccOpenAiMediaBlocks: non-base64 / empty data: URIs are rejected, URLs still pass", () => {
  const convert = convertOpenAiMediaBlock as (record: Json) => Json | null;
  for (const bad of [TEXT_PLAIN, "data:image/png;base64,", `data:;base64,${DATA}`]) {
    assert.equal(convert({ type: "image_url", image_url: { url: bad } }), null, bad);
    assert.equal(convert({ type: "image", image: bad }), null, bad);
    assert.equal(convert({ type: "file", file: { file_data: bad } }), null, bad);
  }
  assert.deepEqual(convert({ type: "image_url", image_url: { url: "https://x.test/a.png" } }), {
    type: "image",
    source: { type: "url", url: "https://x.test/a.png" },
  });
  const blocks = collectClaudeMediaBlocks([
    { type: "image_url", image_url: { url: TEXT_PLAIN } },
    { type: "image_url", image_url: { url: PNG_PARAM } },
  ]);
  assert.deepEqual(blocks, [claudeImage()]);
});

// ---------------------------------------------------------------------------
// R9-P2-1: OpenAI Responses, OpenAI Chat, Kiro, Bedrock
// ---------------------------------------------------------------------------

test("R9 Responses: AI-SDK image with parameterized / uppercase base64 data URI → input_image", () => {
  const out = egress(
    FORMATS.OPENAI_RESPONSES,
    "gpt-4o",
    userMsg(
      { type: "image", image: PNG_PARAM },
      { type: "image", image: PNG_UPPER },
      { type: "image", image: TEXT_PLAIN },
      { type: "file", file: { filename: "a.pdf", file_data: PDF_PARAM } },
      { type: "file_url", file_url: { url: PDF_QUOTED }, mime_type: "application/pdf" }
    )
  );
  const content = (out.input as Json[])[0].content as Json[];
  assert.deepEqual(content[0], { type: "input_image", image_url: PNG_PARAM, detail: "auto" });
  assert.deepEqual(content[1], { type: "input_image", image_url: PNG_UPPER, detail: "auto" });
  assert.notEqual(content[2].type, "input_image", "non-base64 data: is not an AI-SDK image");
  assert.deepEqual(content[3], { type: "input_file", file_data: PDF_PARAM, filename: "a.pdf" });
  assert.deepEqual(content[4], { type: "input_file", file_data: PDF_QUOTED });
  assert.deepEqual(findLeakedInternalKeys(out.input), []);
});

test("R9 filterToOpenAIFormat: parameterized file / file_url data URIs, zero metadata leak", () => {
  const out = openaiHelper.filterToOpenAIFormat({
    messages: [
      {
        role: "user",
        content: [
          { type: "file", file: { file_data: PDF_QUOTED }, mime_type: "application/pdf" },
          { type: "file_url", file_url: { url: PDF_PARAM }, mime_type: "application/pdf" },
          { type: "image_url", image_url: { url: PNG_PARAM }, mime_type: "image/png" },
        ],
      },
    ],
  }) as Json;
  assert.deepEqual(out.messages[0].content, [
    { type: "file", file: { file_data: PDF_QUOTED } },
    { type: "file", file: { file_data: PDF_PARAM } },
    { type: "image_url", image_url: { url: PNG_PARAM } },
  ]);
  assert.deepEqual(findLeakedInternalKeys(out), []);
});

test("R9 Kiro: image_url / AI-SDK image / Claude base64 with parameterized data → valid images", () => {
  const out = egress(
    FORMATS.KIRO,
    "claude-sonnet-4.5",
    userMsg(
      { type: "text", text: "see" },
      { type: "image_url", image_url: { url: PNG_QUOTED } },
      { type: "image_url", image_url: { url: `DATA:IMAGE/JPEG;BASE64,${DATA}` } },
      { type: "image", image: PNG_UPPER },
      { type: "image", image: `data:image/webp;charset=binary;base64,${DATA}` },
      {
        type: "image",
        source: { type: "base64", media_type: "IMAGE/PNG; charset=binary", data: DATA },
      },
      {
        type: "image",
        source: { type: "base64", media_type: "image/gif", data: `data:image/gif;base64,${DATA}` },
      }
    )
  );
  const images = collect(out, (n) => Array.isArray(n.images)).flatMap((n) => n.images);
  assert.deepEqual(images, [
    { format: "png", source: { bytes: DATA } },
    { format: "jpeg", source: { bytes: DATA } },
    { format: "png", source: { bytes: DATA } },
    { format: "webp", source: { bytes: DATA } },
    { format: "png", source: { bytes: DATA } },
    { format: "gif", source: { bytes: DATA } },
  ]);
  assert.deepEqual(dataUriStrings(images), []);
});

test("R9 Kiro: non-base64 / empty data: URIs are rejected cleanly", () => {
  const out = egress(
    FORMATS.KIRO,
    "claude-sonnet-4.5",
    userMsg(
      { type: "text", text: "see" },
      { type: "image_url", image_url: { url: TEXT_PLAIN } },
      { type: "image", image: "data:image/png;base64," },
      { type: "image", image: `data:;base64,${DATA}` }
    )
  );
  assert.deepEqual(
    collect(out, (n) => Array.isArray(n.images)).flatMap((n) => n.images),
    []
  );
});

test("R9 Bedrock: parameterized / uppercase image data URIs → image blocks; others rejected", () => {
  const payload = openAIToBedrockConverse("anthropic.claude-sonnet-4-6", {
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: "see" },
          { type: "image_url", image_url: { url: PNG_PARAM } },
          { type: "image_url", image_url: { url: `DATA:IMAGE/JPG;BASE64,${DATA}` } },
          { type: "image_url", image_url: { url: `data:image/webp ; base64,${DATA}` } },
          { type: "image_url", image_url: { url: TEXT_PLAIN } },
          { type: "image_url", image_url: { url: `data:image/svg+xml;base64,${DATA}` } },
          { type: "image_url", image_url: { url: "data:image/png;base64," } },
        ],
      },
    ],
  }) as Json;
  const content = payload.messages[0].content as Json[];
  const bytes = Uint8Array.from(Buffer.from(DATA, "base64"));
  assert.deepEqual(
    content.map((b) => (b.image ? { format: b.image.format, bytes: b.image.source.bytes } : b)),
    [
      { text: "see" },
      { format: "png", bytes },
      { format: "jpeg", bytes },
      { format: "webp", bytes },
    ]
  );
});
