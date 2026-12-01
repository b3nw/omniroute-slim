import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseEnv } from "node:util";

import { bootstrapEnv } from "../../scripts/build/bootstrap-env.mjs";
import { parseEnvValue } from "../../bin/cli/utils/parseEnvValue.mjs";

function withTempEnv(fn) {
  const originalCwd = process.cwd();
  const originalEnv = { ...process.env };
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-bootstrap-test-"));
  const tempCwd = path.join(tempRoot, "cwd");
  const tempHome = path.join(tempRoot, "home");

  fs.mkdirSync(tempCwd, { recursive: true });
  fs.mkdirSync(tempHome, { recursive: true });

  delete process.env.DATA_DIR;
  delete process.env.XDG_CONFIG_HOME;
  delete process.env.APPDATA;
  delete process.env.JWT_SECRET;
  delete process.env.STORAGE_ENCRYPTION_KEY;
  delete process.env.STORAGE_ENCRYPTION_KEY_VERSION;
  delete process.env.API_KEY_SECRET;
  delete process.env.INITIAL_PASSWORD;
  process.env.HOME = tempHome;
  process.chdir(tempCwd);

  try {
    fn({ tempRoot, tempCwd, tempHome, dataDir: path.join(tempHome, ".omniroute") });
  } finally {
    process.chdir(originalCwd);
    for (const key of Object.keys(process.env)) {
      if (!(key in originalEnv)) delete process.env[key];
    }
    for (const [key, value] of Object.entries(originalEnv)) {
      process.env[key] = value;
    }
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

function writeServerEnv(dataDir, content) {
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, "server.env"), content, "utf8");
}

test("strips an unquoted inline comment", () => {
  withTempEnv(({ dataDir }) => {
    process.env.DATA_DIR = dataDir;
    writeServerEnv(dataDir, "MY_KEY=v  # note\n");

    const env = bootstrapEnv({ quiet: true });

    assert.equal(env.MY_KEY, "v");
  });
});

test("keeps hashes inside quotes", () => {
  withTempEnv(({ dataDir }) => {
    process.env.DATA_DIR = dataDir;
    writeServerEnv(dataDir, "MY_FIRST=\"a#b\"\nMY_SECOND='a#b'\n");

    const env = bootstrapEnv({ quiet: true });

    assert.equal(env.MY_FIRST, "a#b");
    assert.equal(env.MY_SECOND, "a#b");
  });
});

test("strips a comment after a closing quote", () => {
  withTempEnv(({ dataDir }) => {
    process.env.DATA_DIR = dataDir;
    writeServerEnv(dataDir, 'MY_KEY="v"   # note\n');

    const env = bootstrapEnv({ quiet: true });

    assert.equal(env.MY_KEY, "v");
  });
});

test("keeps hashes without preceding whitespace", () => {
  withTempEnv(({ dataDir }) => {
    process.env.DATA_DIR = dataDir;
    writeServerEnv(dataDir, "MY_FIRST=pass#word\nMY_SECOND=https://example.com/page#section\n");

    const env = bootstrapEnv({ quiet: true });

    assert.equal(env.MY_FIRST, "pass#word");
    assert.equal(env.MY_SECOND, "https://example.com/page#section");
  });
});

test("leaves values without hashes unchanged", () => {
  withTempEnv(({ dataDir }) => {
    process.env.DATA_DIR = dataDir;
    writeServerEnv(dataDir, "MY_KEY=v\n");

    const env = bootstrapEnv({ quiet: true });

    assert.equal(env.MY_KEY, "v");
  });
});

test("skips full-line comments", () => {
  withTempEnv(({ dataDir }) => {
    process.env.DATA_DIR = dataDir;
    writeServerEnv(dataDir, "# full line comment\nMY_KEY=value\n");

    const env = bootstrapEnv({ quiet: true });

    assert.equal(env.MY_KEY, "value");
    for (const key of Object.keys(env)) {
      assert.doesNotMatch(key, /^#/);
    }
  });
});

test("treats a comment-only value as empty", () => {
  withTempEnv(({ dataDir }) => {
    process.env.DATA_DIR = dataDir;
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(path.join(dataDir, ".env"), "MY_KEY=  # note\n", "utf8");

    const env = bootstrapEnv({ quiet: true });

    assert.equal(env.MY_KEY, undefined);
  });
});

test("keeps a quoted leading hash as data", () => {
  withTempEnv(({ dataDir }) => {
    process.env.DATA_DIR = dataDir;
    writeServerEnv(dataDir, 'MY_KEY="#s3cret"\n');

    const env = bootstrapEnv({ quiet: true });

    assert.equal(env.MY_KEY, "#s3cret");
  });
});

test("skips lines without an equals sign", () => {
  withTempEnv(({ dataDir }) => {
    process.env.DATA_DIR = dataDir;
    writeServerEnv(dataDir, "MY_KEY # note\nMY_OTHER=value\n");

    const env = bootstrapEnv({ quiet: true });

    assert.equal(env.MY_KEY, undefined);
    assert.equal(env.MY_OTHER, "value");
  });
});

// Synthetic server.env as an operator might write it, and the value each line must read as.
// The readers do no escape processing, so backslashes are kept verbatim.
const ROUND_TRIP_FIXTURE = [
  ['JWT_SECRET="#mysecret"', "JWT_SECRET", "#mysecret"],
  ['API_KEY="#hash123"', "API_KEY", "#hash123"],
  ['DB_PASS="pass # word"', "DB_PASS", "pass # word"],
  [`MSG="has 'single' and \\"double\\" quotes"`, "MSG", `has 'single' and \\"double\\" quotes`],
  [`PLAIN_QUOTES='say "hi"'`, "PLAIN_QUOTES", 'say "hi"'],
  [`WRAPPED='"literal"'`, "WRAPPED", '"literal"'],
  ['PATH_VAL="path\\\\to\\\\dir"', "PATH_VAL", "path\\\\to\\\\dir"],
  ["WIN_PATH=C:\\data\\omniroute", "WIN_PATH", "C:\\data\\omniroute"],
  ['PADDED="  padded value  "', "PADDED", "  padded value  "],
  ["HASH_IN_WORD=pass#word", "HASH_IN_WORD", "pass#word"],
  ['EMPTY=""', "EMPTY", ""],
  ["BARE=", "BARE", ""],
] as const;

function serverEnvPath(dataDir) {
  return path.join(dataDir, "server.env");
}

// Drop a generated secret so the next bootstrap run has to regenerate it and rewrite
// server.env from the values it just parsed (as when an upgrade adds a required secret).
function forceRewriteOnNextRun(dataDir) {
  const lines = fs.readFileSync(serverEnvPath(dataDir), "utf8").split("\n");
  fs.writeFileSync(
    serverEnvPath(dataDir),
    lines.filter((line) => !line.startsWith("API_KEY_SECRET=")).join("\n"),
    "utf8"
  );
}

function persistedValueLines(dataDir) {
  return fs
    .readFileSync(serverEnvPath(dataDir), "utf8")
    .split("\n")
    .filter((line) => line && !line.startsWith("#") && !line.startsWith("API_KEY_SECRET="));
}

test("rewriting server.env preserves quoted values across consecutive bootstrap runs", () => {
  withTempEnv(({ dataDir }) => {
    for (const [, key] of ROUND_TRIP_FIXTURE) delete process.env[key];
    process.env.DATA_DIR = dataDir;
    writeServerEnv(dataDir, ROUND_TRIP_FIXTURE.map(([line]) => line).join("\n") + "\n");

    const runs = [];
    let firstLines;
    for (let run = 1; run <= 3; run++) {
      if (run > 1) forceRewriteOnNextRun(dataDir);
      const before = fs.readFileSync(serverEnvPath(dataDir), "utf8");

      const env = bootstrapEnv({ quiet: true });

      assert.notEqual(
        fs.readFileSync(serverEnvPath(dataDir), "utf8"),
        before,
        `run ${run} rewrites server.env`
      );
      for (const [, key, expected] of ROUND_TRIP_FIXTURE) {
        assert.equal(env[key], expected, `run ${run}: ${key}`);
      }
      // Every written line reads back identically through the command-line reader too.
      for (const line of persistedValueLines(dataDir)) {
        const eq = line.indexOf("=");
        const key = line.slice(0, eq);
        assert.equal(parseEnvValue(line.slice(eq + 1)), env[key], `run ${run}: CLI ${key}`);
      }

      const lines = persistedValueLines(dataDir);
      if (run === 1) firstLines = lines;
      else assert.deepEqual(lines, firstLines, `run ${run}: rewrite is stable`);
      runs.push(env);
    }

    // The secret was never truncated or regenerated, and nothing else rotated either.
    for (const env of runs) {
      assert.equal(env.JWT_SECRET, "#mysecret");
      assert.equal(env.STORAGE_ENCRYPTION_KEY, runs[0].STORAGE_ENCRYPTION_KEY);
    }
  });
});

test("rewriting server.env quotes only values the reader would otherwise alter", () => {
  withTempEnv(({ dataDir }) => {
    for (const [, key] of ROUND_TRIP_FIXTURE) delete process.env[key];
    process.env.DATA_DIR = dataDir;
    writeServerEnv(dataDir, ROUND_TRIP_FIXTURE.map(([line]) => line).join("\n") + "\n");

    bootstrapEnv({ quiet: true });

    const written = Object.fromEntries(
      persistedValueLines(dataDir).map((line) => {
        const eq = line.indexOf("=");
        return [line.slice(0, eq), line.slice(eq + 1)];
      })
    );
    assert.equal(written.JWT_SECRET, '"#mysecret"');
    assert.equal(written.API_KEY, '"#hash123"');
    assert.equal(written.DB_PASS, '"pass # word"');
    assert.equal(written.PLAIN_QUOTES, `'say "hi"'`);
    assert.equal(written.PADDED, '"  padded value  "');
    assert.equal(written.WIN_PATH, "C:\\data\\omniroute");
    assert.equal(written.HASH_IN_WORD, '"pass#word"');
    assert.equal(written.EMPTY, "");
    assert.equal(written.BARE, "");
    assert.match(written.STORAGE_ENCRYPTION_KEY, /^[0-9a-f]{64}$/, "generated hex stays unquoted");
  });
});

// Synthetic values a standard dotenv parser reads differently from OmniRoute's readers unless
// the rewrite quotes them: dotenv and Node's util.parseEnv start a comment at any unquoted `#`,
// and expand `\n` inside double quotes. Raw backslashes are kept verbatim.
const PORTABILITY_FIXTURE = [
  ["HASH_MID=pass#word", "HASH_MID", "pass#word", '"pass#word"'],
  [
    "ANCHOR_URL=https://example.com/docs#section#anchor",
    "ANCHOR_URL",
    "https://example.com/docs#section#anchor",
    '"https://example.com/docs#section#anchor"',
  ],
  ["WIN_HASH_PATH=C:\\new\\dir#1", "WIN_HASH_PATH", "C:\\new\\dir#1", "'C:\\new\\dir#1'"],
  ["UNIX_HASH_PATH=/srv/omni#data/dir", "UNIX_HASH_PATH", "/srv/omni#data/dir", '"/srv/omni#data/dir"'],
  ["WIN_PATH=C:\\data\\omniroute", "WIN_PATH", "C:\\data\\omniroute", "C:\\data\\omniroute"],
  ["UNIX_PATH=/var/lib/omniroute", "UNIX_PATH", "/var/lib/omniroute", "/var/lib/omniroute"],
  [`SINGLE_IN='it's'`, "SINGLE_IN", "it's", `"it's"`],
  [
    `MIXED="has 'single' and "double" quotes"`,
    "MIXED",
    `has 'single' and "double" quotes`,
    `'has 'single' and "double" quotes'`,
  ],
] as const;

// A value holding both quote characters has no escape-free form Node's util.parseEnv reads
// back (and parseEnvValue does no escape processing), so it is checked through the OmniRoute
// readers only.
const NOT_PORTABLE_TO_STANDARD_PARSER = new Set(["MIXED"]);

function writtenValues(dataDir) {
  return Object.fromEntries(
    persistedValueLines(dataDir).map((line) => {
      const eq = line.indexOf("=");
      return [line.slice(0, eq), line.slice(eq + 1)];
    })
  );
}

test("rewriting server.env quotes every hash so standard dotenv parsers read it back", () => {
  withTempEnv(({ dataDir }) => {
    for (const [, key] of PORTABILITY_FIXTURE) delete process.env[key];
    process.env.DATA_DIR = dataDir;
    writeServerEnv(dataDir, PORTABILITY_FIXTURE.map(([line]) => line).join("\n") + "\n");

    const env = bootstrapEnv({ quiet: true });

    const written = writtenValues(dataDir);
    const standard = parseEnv(fs.readFileSync(serverEnvPath(dataDir), "utf8"));
    for (const [, key, expected, expectedWritten] of PORTABILITY_FIXTURE) {
      assert.equal(env[key], expected, `${key} parsed`);
      assert.equal(written[key], expectedWritten, `${key} written form`);
      assert.equal(parseEnvValue(written[key]), expected, `${key} CLI reader`);
      if (!NOT_PORTABLE_TO_STANDARD_PARSER.has(key)) {
        assert.equal(standard[key], expected, `${key} util.parseEnv`);
      }
    }
  });
});

test("a CRLF server.env reads without carriage returns and rewrites LF-only", () => {
  withTempEnv(({ dataDir }) => {
    for (const [, key] of PORTABILITY_FIXTURE) delete process.env[key];
    process.env.DATA_DIR = dataDir;
    writeServerEnv(dataDir, PORTABILITY_FIXTURE.map(([line]) => line).join("\r\n") + "\r\n");

    const env = bootstrapEnv({ quiet: true });

    for (const [, key, expected] of PORTABILITY_FIXTURE) {
      assert.equal(env[key], expected, `${key} carries no stray \\r`);
    }
    assert.doesNotMatch(fs.readFileSync(serverEnvPath(dataDir), "utf8"), /\r/);
    const written = writtenValues(dataDir);
    for (const [, key, , expectedWritten] of PORTABILITY_FIXTURE) {
      assert.equal(written[key], expectedWritten, `${key} written form`);
    }
  });
});

test("three bootstrap rewrite cycles of portable values are byte-identical", () => {
  withTempEnv(({ dataDir }) => {
    for (const [, key] of PORTABILITY_FIXTURE) delete process.env[key];
    process.env.DATA_DIR = dataDir;
    writeServerEnv(dataDir, PORTABILITY_FIXTURE.map(([line]) => line).join("\n") + "\n");

    let firstBody;
    for (let run = 1; run <= 3; run++) {
      if (run > 1) forceRewriteOnNextRun(dataDir);

      const env = bootstrapEnv({ quiet: true });

      // Everything but the timestamp header and the deliberately regenerated secret.
      const body = persistedValueLines(dataDir).join("\n");
      if (run === 1) firstBody = body;
      else assert.equal(body, firstBody, `run ${run}: rewrite is byte-identical`);

      const standard = parseEnv(fs.readFileSync(serverEnvPath(dataDir), "utf8"));
      for (const [, key, expected] of PORTABILITY_FIXTURE) {
        assert.equal(env[key], expected, `run ${run}: ${key}`);
        if (!NOT_PORTABLE_TO_STANDARD_PARSER.has(key)) {
          assert.equal(standard[key], expected, `run ${run}: util.parseEnv ${key}`);
        }
      }
    }
  });
});

test("matches the command-line reader on a shared vector", () => {
  const raws = [
    "v",
    "v  # note",
    '"a#b"',
    "'a#b'",
    '"v"   # note',
    "pass#word",
    "https://example.com/page#section",
  ];
  for (const raw of raws) {
    withTempEnv(({ dataDir }) => {
      process.env.DATA_DIR = dataDir;
      writeServerEnv(dataDir, `MY_KEY=${raw}\n`);

      const env = bootstrapEnv({ quiet: true });

      assert.equal(env.MY_KEY, parseEnvValue(raw));
    });
  }
});
