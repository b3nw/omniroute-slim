#!/usr/bin/env node

/**
 * Docker healthcheck script for OmniRoute.
 * Probes the lightweight /healthz endpoint on the dashboard port.
 * /api/monitoring/health is the deep human/dashboard check (SQLite ping);
 * using it as Docker HEALTHCHECK marks the container Unhealthy whenever the
 * event loop is busy (#10052) and can restart the only replica mid-session.
 * Used by Dockerfile and docker-compose files.
 *
 * #10311 — the container HEALTHCHECK previously probed the heavy
 * /api/monitoring/health path (synchronous SQLite reads + deep monitoring
 * aggregation) on the same single-process event loop as catalog rebuild /
 * long-context compression. Under load that probe could stall past the 5s
 * timeout and flip the container `unhealthy`, restarting it mid-session and
 * killing active SSE streams. /healthz is a pure in-memory lifecycle check
 * with no DB access. Operators who want the deep monitoring probe can opt
 * back in with OMNIROUTE_HEALTHCHECK_PATH.
 *
 * #3151 — in some Docker network setups the server binds to a container IP and
 * a probe against `127.0.0.1` is not reachable, while `localhost`/`::1` (or vice
 * versa) is. The previous version probed ONLY `127.0.0.1` and swallowed every
 * error, so the container was reported `unhealthy` with an empty, undiagnosable
 * `State.Health[].Output`. We now try an ordered list of hosts and surface the
 * last error on total failure.
 *
 * Bridge Network Fix: Also probes the container's internal bridge IP (e.g., 172.17.0.2)
 * to handle Docker network setups that isolate loopback interfaces.
 */

import { pathToFileURL } from "node:url";
import os, { networkInterfaces } from "node:os";
import fs from "node:fs";
import path from "node:path";

const DEFAULT_HOSTS = ["127.0.0.1", "localhost", "::1"];
const DEFAULT_TIMEOUT_MS = 1500;
const DEFAULT_TOTAL_TIMEOUT_MS = 3500;
const DEFAULT_HEALTH_PATH = "/healthz";

function normalizeBasePath(value) {
  const trimmed = typeof value === "string" ? value.trim() : "";
  if (!trimmed || trimmed === "/") return "";
  if (!trimmed.startsWith("/") || /[?#\\]/.test(trimmed)) return "";
  const segments = trimmed.split("/").filter(Boolean);
  if (segments.some((segment) => segment === "." || segment === "..")) return "";
  return `/${segments.join("/")}`;
}

/**
 * Normalize an explicit health-check path override (OMNIROUTE_HEALTHCHECK_PATH).
 * Returns "" when absent/invalid so callers fall back to DEFAULT_HEALTH_PATH.
 * Mirrors normalizeBasePath's safety rules (no query/hash/backslash, no "." /
 * ".." segments, must start with "/").
 */
function normalizeHealthPath(value) {
  const trimmed = typeof value === "string" ? value.trim() : "";
  if (!trimmed) return "";
  if (!trimmed.startsWith("/") || /[?#\\]/.test(trimmed)) return "";
  const segments = trimmed.split("/").filter(Boolean);
  if (segments.some((segment) => segment === "." || segment === "..")) return "";
  return `/${segments.join("/")}`;
}

/**
 * Resolve the health route to probe. By default the lightweight /healthz
 * lifecycle endpoint (pure in-memory, no DB reads). An explicit
 * OMNIROUTE_HEALTHCHECK_PATH override opts back into the deep monitoring
 * probe. The configured Next.js basePath is always prefixed.
 *
 * @param {string} [basePathValue] value of OMNIROUTE_BASE_PATH
 * @param {string} [healthPathValue] value of OMNIROUTE_HEALTHCHECK_PATH
 */
export function resolveHealthPath(basePathValue, healthPathValue) {
  const basePath = normalizeBasePath(basePathValue);
  const healthPath = normalizeHealthPath(healthPathValue) || DEFAULT_HEALTH_PATH;
  return basePath ? `${basePath}${healthPath}` : healthPath;
}

/**
 * Get the primary non-loopback IPv4 address (container internal IP).
 * Falls back to null if unable to determine.
 */
function getContainerInternalIP() {
  try {
    const interfaces = networkInterfaces();
    for (const [name, addrs] of Object.entries(interfaces)) {
      // Skip loopback and docker0, prioritize eth0/veth interfaces
      if (name.startsWith("lo") || name === "docker0") continue;
      const ipv4 = addrs?.find((a) => a.family === "IPv4" && !a.internal);
      if (ipv4) return ipv4.address;
    }
  } catch {
    // silently ignore if unable to read interfaces
  }
  return null;
}

/**
 * Build the health URL for a host, bracketing IPv6 literals (e.g. `::1`).
 * @param {string} host
 * @param {string|number} port
 * @param {string} healthPath path to probe, including any basePath prefix
 */
function healthUrl(host, port, healthPath = DEFAULT_HEALTH_PATH) {
  const hostPart = host.includes(":") ? `[${host}]` : host;
  return `http://${hostPart}:${port}${healthPath}`;
}

/**
 * Probe the health endpoint across an ordered list of hosts. Resolves with the
 * first host that returns a 2xx response; rejects with the last error if every
 * host fails. Each attempt is bounded by a per-host timeout so one unreachable
 * host cannot hang the whole probe.
 *
 * @param {object} opts
 * @param {string|number} opts.port
 * @param {string[]} [opts.hosts]
 * @param {typeof fetch} [opts.fetchImpl]
 * @param {number} [opts.timeoutMs]
 * @param {string} [opts.healthPath]
 * @returns {Promise<string>} the host that succeeded
 */
export async function probeHealth({
  port,
  hosts = DEFAULT_HOSTS,
  fetchImpl = fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  totalTimeoutMs = DEFAULT_TOTAL_TIMEOUT_MS,
  healthPath = DEFAULT_HEALTH_PATH,
} = {}) {
  let lastError = new Error("no hosts to probe");
  // A later host's transport error (e.g. `::1` ECONNREFUSED when the server
  // binds IPv4 only) must not mask an earlier HTTP response whose status/body
  // drives the lifecycle-aware self-restart logic.
  let lastHttpError = null;
  // Bound the cumulative multi-host probe strictly below Docker's 5s HEALTHCHECK
  // timeout so a hung event loop fails cleanly and triggers self-restart tracking
  // instead of being SIGKILL'd mid-loop before handleHealthcheckOutcome() runs.
  const deadline =
    Number.isFinite(totalTimeoutMs) && totalTimeoutMs > 0 ? Date.now() + totalTimeoutMs : Infinity;
  for (const host of hosts) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    const attemptTimeoutMs = Math.max(1, Math.min(timeoutMs, remaining));
    try {
      const res = await fetchImpl(healthUrl(host, port, healthPath), {
        signal: AbortSignal.timeout(attemptTimeoutMs),
      });
      // Always drain the body so the socket is released and the lifecycle
      // payload ("starting", "unhealthy: ...") is available for diagnostics.
      const bodyText =
        typeof res.text === "function" ? (await res.text().catch(() => "")).trim() : "";
      if (res.ok) return host;
      const httpError = new Error(
        `${host}: HTTP ${res.status}${bodyText ? ` (${bodyText.slice(0, 80)})` : ""}`
      );
      httpError.status = res.status;
      httpError.body = bodyText;
      lastHttpError = httpError;
      lastError = httpError;
    } catch (err) {
      lastError = new Error(`${host}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  throw lastHttpError ?? lastError;
}

function parsePositiveInt(value, fallback) {
  const parsed = Number.parseInt(String(value ?? ""), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/**
 * Resolve the container boot epoch: PID 1's starttime (field 22 of
 * /proc/1/stat, clock ticks since host boot). A container restart creates a
 * new PID namespace, so the value changes even though `/tmp` (and therefore
 * the state file) survives a same-container restart (#52).
 *
 * @param {object} [opts]
 * @param {string} [opts.statPath]
 * @param {(file: string, encoding: "utf8") => string} [opts.readFile]
 * @returns {string|null} the epoch, or null when unknown (unreadable/corrupt)
 */
export function resolveBootEpoch({ statPath = "/proc/1/stat", readFile = fs.readFileSync } = {}) {
  try {
    const raw = String(readFile(statPath, "utf8"));
    // Field 2 (comm) is parenthesised and may contain spaces or ")", so split
    // after the LAST ")": the remainder starts at field 3, putting field 22 at [19].
    const closeParen = raw.lastIndexOf(")");
    if (closeParen < 0) return null;
    const starttime = raw
      .slice(closeParen + 1)
      .trim()
      .split(/\s+/)[19];
    return typeof starttime === "string" && /^\d+$/.test(starttime) ? starttime : null;
  } catch {
    return null;
  }
}

function readHealthState(stateFilePath) {
  const fallback = { armed: false, consecutiveFailures: 0, updatedAt: 0, bootEpoch: undefined };
  try {
    const parsed = JSON.parse(fs.readFileSync(stateFilePath, "utf8"));
    if (!parsed || typeof parsed !== "object") return fallback;
    return {
      armed: parsed.armed === true,
      consecutiveFailures:
        Number.isFinite(parsed.consecutiveFailures) && parsed.consecutiveFailures > 0
          ? Math.floor(parsed.consecutiveFailures)
          : 0,
      updatedAt: Number.isFinite(parsed.updatedAt) ? parsed.updatedAt : 0,
      // A legacy file with no epoch field (or a `null` unknown epoch) stays
      // `undefined`, which never matches, so the upgrade clears a poisoned counter.
      bootEpoch:
        typeof parsed.bootEpoch === "string" && parsed.bootEpoch.length > 0
          ? parsed.bootEpoch
          : undefined,
    };
  } catch {
    return fallback;
  }
}

function writeHealthState(stateFilePath, state) {
  try {
    fs.writeFileSync(stateFilePath, JSON.stringify(state));
  } catch {
    // best effort — a read-only tmp must never fail the healthcheck itself
  }
}

/**
 * Track consecutive healthcheck outcomes across invocations (each Docker
 * HEALTHCHECK run is a fresh process, so state lives in a small JSON file) and
 * self-restart the server when it stays unhealthy. Docker itself never
 * restarts an `unhealthy` container without an orchestrator, so after
 * OMNIROUTE_HEALTHCHECK_RESTART_RETRIES consecutive failures we signal PID 1
 * (SIGTERM, escalating to SIGKILL two probes later) so the restart policy kicks in.
 *
 * The counter only "arms" after the server has been seen healthy once (or
 * explicitly reports itself unhealthy), so a slow cold start / graceful
 * shutdown is never killed.
 *
 * #52 — the state carries a boot epoch (see resolveBootEpoch). State left by a
 * previous container boot (or a legacy file without an epoch) is treated as
 * unarmed, so a self-restart cannot resume armed and kill the next cold boot.
 * An unknown (`null`) epoch fails open: two unknown epochs cannot prove the
 * same boot, so persisted state is never reused and the probe never arms or
 * signals — it only reports health.
 */
export function handleHealthcheckOutcome({
  ok,
  error,
  env = process.env,
  stateFilePath,
  killFn = process.kill,
  nowMs = Date.now,
  stderr = process.stderr,
  bootEpoch: injectedBootEpoch = resolveBootEpoch(),
} = {}) {
  // An empty-string epoch is as unknown as an unreadable one.
  const bootEpoch =
    typeof injectedBootEpoch === "string" && injectedBootEpoch.length > 0
      ? injectedBootEpoch
      : null;
  const statePath =
    stateFilePath ||
    env.OMNIROUTE_HEALTHCHECK_STATE_FILE ||
    path.join(os.tmpdir(), "omniroute-healthcheck-state.json");
  const persisted = readHealthState(statePath);
  const epochKnown = bootEpoch !== null;
  const prior =
    epochKnown && persisted.bootEpoch === bootEpoch
      ? persisted
      : { armed: false, consecutiveFailures: 0 };

  if (ok === true) {
    writeHealthState(statePath, {
      armed: epochKnown,
      consecutiveFailures: 0,
      updatedAt: nowMs(),
      bootEpoch,
    });
    return { action: "healthy", consecutiveFailures: 0, armed: epochKnown };
  }

  const status = error?.status ?? null;
  const body = String(error?.body ?? "")
    .trim()
    .toLowerCase();

  const isLifecycleTransient =
    status === 503 &&
    (body === "starting" ||
      body.startsWith("starting\n") ||
      body === "stopping" ||
      body.startsWith("stopping\n"));
  if (isLifecycleTransient) {
    writeHealthState(statePath, {
      armed: false,
      consecutiveFailures: 0,
      updatedAt: nowMs(),
      bootEpoch,
    });
    return { action: "transient_lifecycle", consecutiveFailures: 0, armed: false };
  }

  const explicitUnhealthy =
    body.startsWith("unhealthy") || (status === 503 && body.includes('"unhealthy"'));
  if (!prior.armed && !explicitUnhealthy) {
    writeHealthState(statePath, {
      armed: false,
      consecutiveFailures: 0,
      updatedAt: nowMs(),
      bootEpoch,
    });
    return { action: "cold_start_unarmed", consecutiveFailures: 0, armed: false };
  }

  const armed = epochKnown;
  const consecutiveFailures = (prior.consecutiveFailures || 0) + 1;
  writeHealthState(statePath, { armed, consecutiveFailures, updatedAt: nowMs(), bootEpoch });

  const selfRestartFlag = String(env.OMNIROUTE_HEALTHCHECK_SELF_RESTART ?? "")
    .trim()
    .toLowerCase();
  const selfRestartEnabled = selfRestartFlag !== "0" && selfRestartFlag !== "false";
  const restartRetries = parsePositiveInt(env.OMNIROUTE_HEALTHCHECK_RESTART_RETRIES, 3);
  const targetPid = parsePositiveInt(env.OMNIROUTE_HEALTHCHECK_RESTART_PID, 1);

  if (selfRestartEnabled && epochKnown && consecutiveFailures >= restartRetries) {
    const signal = consecutiveFailures >= restartRetries + 2 ? "SIGKILL" : "SIGTERM";
    stderr.write(
      `healthcheck self-restart: ${consecutiveFailures} consecutive unhealthy probes (threshold=${restartRetries}); sending ${signal} to PID ${targetPid}\n`
    );
    try {
      killFn(targetPid, signal);
    } catch (killErr) {
      stderr.write(
        `healthcheck self-restart: failed to send ${signal} to PID ${targetPid}: ${
          killErr instanceof Error ? killErr.message : String(killErr)
        }\n`
      );
    }
    return { action: "restart_triggered", signal, targetPid, consecutiveFailures, armed };
  }

  return { action: "unhealthy_counted", consecutiveFailures, armed };
}

async function main() {
  const port = process.env.DASHBOARD_PORT || process.env.PORT || "20128";

  // Build host list: defaults + detected container bridge IP
  const hosts = [...DEFAULT_HOSTS];
  const containerIP = getContainerInternalIP();
  if (containerIP && !hosts.includes(containerIP)) {
    hosts.push(containerIP);
  }

  try {
    const healthPath = resolveHealthPath(
      process.env.OMNIROUTE_BASE_PATH,
      process.env.OMNIROUTE_HEALTHCHECK_PATH
    );
    await probeHealth({ port, hosts, healthPath });
    handleHealthcheckOutcome({ ok: true });
    process.exit(0);
  } catch (err) {
    // Surface the failure so `docker inspect ... .State.Health[].Output` is
    // diagnostic instead of empty (#3151).
    handleHealthcheckOutcome({ ok: false, error: err });
    process.stderr.write(`healthcheck failed: ${err instanceof Error ? err.message : err}\n`);
    process.exit(1);
  }
}

// Only auto-run when invoked as the entrypoint (so importing the helper in
// tests does not trigger a real probe + process.exit).
const isEntrypoint =
  Boolean(process.argv[1]) && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isEntrypoint) {
  main();
}
