import { test } from "node:test";
import assert from "node:assert/strict";
import {
  fitRequestImages,
  normalizeImageBuffer,
  normalizeDataUri,
} from "../../open-sse/utils/imageNormalize.ts";
import { randomBytes } from "node:crypto";

test("passthrough when input is not a decodable image (sharp absent or garbage bytes)", async () => {
  const junk = Buffer.from("not-an-image");
  const out = await normalizeImageBuffer(junk);
  assert.equal(out.resized, false);
  assert.ok(out.buffer.equals(junk));
});

test("normalizeDataUri never throws and preserves the uri on failure", async () => {
  const uri = "data:image/png;base64,%%%broken%%%";
  assert.equal(await normalizeDataUri(uri), uri);
});

// Só roda quando sharp estiver instalado (optionalDependency presente no devbox):
test("downscales a large PNG to the long-edge cap when sharp is available", async (t) => {
  let sharp: typeof import("sharp");
  try {
    sharp = (await import("sharp")).default as never;
  } catch {
    t.skip("sharp not installed");
    return;
  }
  const big = await sharp({ create: { width: 4096, height: 100, channels: 3, background: "#fff" } })
    .png()
    .toBuffer();
  const out = await normalizeImageBuffer(big, { maxLongEdge: 2048 });
  assert.equal(out.resized, true);
  const meta = await sharp(out.buffer).metadata();
  assert.equal(meta.width, 2048);
});

test("downscales a height-dominant PNG to the long-edge cap on the height axis", async (t) => {
  let sharp: typeof import("sharp");
  try {
    sharp = (await import("sharp")).default as never;
  } catch {
    t.skip("sharp not installed");
    return;
  }
  const tall = await sharp({
    create: { width: 100, height: 4096, channels: 3, background: "#fff" },
  })
    .png()
    .toBuffer();
  const out = await normalizeImageBuffer(tall, { maxLongEdge: 2048 });
  assert.equal(out.resized, true);
  const meta = await sharp(out.buffer).metadata();
  assert.equal(meta.height, 2048);
});

test("fitRequestImages fits Anthropic and OpenAI inline images like Pi", async (t) => {
  let sharp: typeof import("sharp");
  try {
    sharp = (await import("sharp")).default as never;
  } catch {
    t.skip("sharp not installed");
    return;
  }
  // Too wide: 3000x1200 must become 2000x800, not 2000x2000 or 3000x1200.
  const wide = await sharp({
    create: { width: 3000, height: 1200, channels: 3, background: "#369" },
  })
    .png()
    .toBuffer();
  // Within 2000 px but over 4.5 MB of base64: random pixels defeat PNG compression.
  const noisy = await sharp(randomBytes(1800 * 1800 * 3), {
    raw: { width: 1800, height: 1800, channels: 3 },
  })
    .png()
    .toBuffer();
  assert.ok(Math.ceil(noisy.length / 3) * 4 > 4.5 * 1024 * 1024);
  const small = await sharp({ create: { width: 40, height: 30, channels: 3, background: "#000" } })
    .png()
    .toString("base64");
  const smallSource = { type: "base64", media_type: "image/png", data: small };
  const body = {
    messages: [
      {
        role: "user",
        content: [
          {
            type: "image",
            source: { type: "base64", media_type: "image/png", data: wide.toString("base64") },
          },
          {
            type: "image_url",
            image_url: { url: `data:image/png;base64,${noisy.toString("base64")}` },
          },
          { type: "image", source: smallSource },
        ],
      },
    ],
  };
  const out = (await fitRequestImages(body)) as typeof body;
  assert.notEqual(out, body);
  assert.equal(
    body.messages[0].content[0].source?.data,
    wide.toString("base64"),
    "input not mutated"
  );

  const wideOut = out.messages[0].content[0].source!;
  const wideMeta = await sharp(Buffer.from(wideOut.data, "base64")).metadata();
  assert.deepEqual([wideMeta.width, wideMeta.height], [2000, 800]);
  assert.equal(wideOut.media_type, `image/${wideMeta.format === "jpeg" ? "jpeg" : "png"}`);

  const uri = out.messages[0].content[1].image_url!.url;
  const data = uri.slice(uri.indexOf(";base64,") + 8);
  assert.ok(data.length < 4.5 * 1024 * 1024);
  const noisyMeta = await sharp(Buffer.from(data, "base64")).metadata();
  assert.equal(uri.slice(5, uri.indexOf(";")), `image/${noisyMeta.format}`);

  assert.equal(out.messages[0].content[2].source, smallSource, "fitting images stay untouched");
  const untouched = {
    messages: [{ role: "user", content: [{ type: "image", source: smallSource }] }],
  };
  assert.equal(await fitRequestImages(untouched), untouched);
});
