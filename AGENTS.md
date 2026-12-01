# OmniRoute-Slim Contributor & Agent Guidelines

> **Single source of truth.** This file holds the project rules, conventions, architectural boundaries, and workflow instructions for contributors and coding agents working on `OmniRoute-Slim`.

---

## 1. Project Boundaries & Core Invariants

`OmniRoute-Slim` is a streamlined, decoupled LLM proxy and router forked from [`OmniRoute`](https://github.com/cheaper-inference/OmniRoute) (`cheaper-inference/OmniRoute`). It keeps the core proxying, streaming format translation, catalog sync, model combos, upstream forward proxies, quota tracking, and WebUI management, and excises peripheral subsystems.

1. **Never re-introduce excised subsystems**: Do not add back the MITM local cert proxy (`src/mitm/`, tunnels), autonomous/multi-agent frameworks (A2A/Conductor/Skills/ACP), vector memory/RAG (`sqlite-vec`, `onnxruntime-node`), IDE/CLI helpers, gamification, or non-Tier-1 locale bundles.
2. **Preserve upstream forward proxying & TLS emulation**: HTTP, HTTPS, and SOCKS5 (with remote DNS) forward proxies, proxy pools, and TLS JA3/JA4 fingerprinting in `proxyFetch.ts` are core features.
3. **Preserve quota & credential health systems**: Quota pools, spend limits, Antigravity dual-quota tracking, single-flight OAuth locks, prompt compression, and credential health probing are core features.
4. **Preserve Tier 1 localization**: English (default) plus German, Spanish, French, Japanese, Brazilian Portuguese, and Simplified Chinese, strictly aligned to retained features. Do not re-import unpruned or non-Tier-1 locale bundles.
5. **Keep extension points neutral**: `open-sse/extensions/*` and `src/extensions/*` stay generic and empty-by-default in the public core, so builds and unit tests remain self-contained.

---

## 2. OSS Development Workflow & Quality Gates

1. **Branch-first development**:
   - Do feature work, refactors, and bug fixes on focused topic branches (optionally in git worktrees) cut from `main`.
   - Never commit directly to `main` without passing the verification commands in §3.
2. **Feature ledger**:
   - Register each new capability and its unit test paths in `ops/features.json` (code capabilities and verification tests only).
   - Verify the ledger with `node scripts/generate-features-matrix.mjs --check`.
3. **Runtime build identity**:
   - The `Dockerfile` embeds OCI labels (`revision`, `ref.name`, `version`, `created`) and optional build metadata.
   - Build metadata is surfaced via `GET /api/system/version` (`src/lib/system/buildInfo.ts`).
4. **Local hygiene**:
   - Never commit scratch notes, `.tsbuildinfo*` files, `AGENTS.override.md`, or `CLAUDE.local.md`.
   - Never include credentials, secrets, or host-specific paths in source or tests.

---

## 3. Tooling & Verification Commands

```bash
# Install dependencies
npm install

# Start development server
npm run dev

# TypeScript checks
npm run typecheck:core
npm run check:open-sse-typecheck

# Verify the feature ledger
node scripts/generate-features-matrix.mjs --check

# Run unit tests
npm run test

# Run a single focused unit test
node --import tsx/esm --test tests/unit/your-file.test.ts

# Production build
npm run build
```
