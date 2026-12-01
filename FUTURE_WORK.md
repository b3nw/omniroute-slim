# Future Work

## RenderHour provider support (#18103)

Round 2 `[P2]` findings deferred by the maintainer; see `/workspace/profiles/developer/stash/fanout-v3854-18103/r2-findings.md`.

- [P2] Include proxy setup and OAuth refresh in the request deadline (`mediaConnectionDispatch.ts` runs `resolveProxyForConnection` / `checkAndRefreshToken` before `startRenderhourDeadline`; source: `/workspace/profiles/developer/stash/fanout-v3854-18103/r2-findings.md`).
- [P2] Propagate cancellation into reference and image output fetches (`resolveImageSource` calls `fetchRemoteImage` without a `signal`; source: `/workspace/profiles/developer/stash/fanout-v3854-18103/r2-findings.md`).
- [P2] Preserve timeout and cancellation when reading error bodies (`readError` swallows `response.text()` aborts and returns the upstream status; source: `/workspace/profiles/developer/stash/fanout-v3854-18103/r2-findings.md`).
- [P2] Do not dispatch with an expired token after refresh fails (`checkAndRefreshToken` returns the expired credentials when `refreshRenderhourToken` fails; source: `/workspace/profiles/developer/stash/fanout-v3854-18103/r2-findings.md`).
