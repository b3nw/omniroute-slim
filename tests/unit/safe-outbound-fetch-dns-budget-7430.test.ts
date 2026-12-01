/**
 * #7430 — the `public-only` DNS preflight and the fetch share one timeout budget.
 *
 * Before the fix the lookup could spend up to min(timeoutMs, 5000) and the fetch then started
 * with the full timeoutMs again, so a slow resolver stretched a request to roughly twice its
 * budget. These tests pin the shared deadline with functional assertions (was fetch called,
 * which error code, which timeoutMs) and only generous elapsed-time upper bounds.
 */
import test from "node:test";
import assert from "node:assert/strict";

const { SafeOutboundFetchError, safeOutboundFetch } =
  await import("../../src/shared/network/safeOutboundFetch.ts");

type SafeError = InstanceType<typeof SafeOutboundFetchError>;
type Answer = { address: string; family: number };

const originalFetch = globalThis.fetch;

test.afterEach(() => {
  globalThis.fetch = originalFetch;
});

const PUBLIC_ADDRESS = { address: "93.184.216.34", family: 4 };

function delayedLookup(delayMs: number, result: () => Promise<unknown[]> | unknown[]) {
  let calls = 0;
  const lookup = (_host: string) => {
    calls += 1;
    return new Promise<Answer[]>((resolve, reject) => {
      setTimeout(() => {
        Promise.resolve()
          .then(result)
          .then((value) => resolve(value as Answer[]), reject);
      }, delayMs);
    });
  };
  return { lookup, calls: () => calls };
}

/** A fetch that never answers until its signal aborts; records the calls it receives. */
function installStalledFetch() {
  const state = { calls: 0 };
  globalThis.fetch = (async (_url: string, init: RequestInit = {}) => {
    state.calls += 1;
    return new Promise((_resolve, reject) => {
      const fail = () => {
        const error = new Error("aborted");
        error.name = "AbortError";
        reject(error);
      };
      if (init.signal?.aborted) return fail();
      init.signal?.addEventListener("abort", fail, { once: true });
    });
  }) as typeof fetch;
  return state;
}

function installCountingFetch(respond: () => Response) {
  const state = { calls: 0 };
  globalThis.fetch = (async () => {
    state.calls += 1;
    return respond();
  }) as typeof fetch;
  return state;
}

function assertTimeout(error: unknown, timeoutMs: number) {
  assert.ok(error instanceof SafeOutboundFetchError, `expected SafeOutboundFetchError: ${error}`);
  assert.equal((error as SafeError).code, "TIMEOUT");
  assert.equal((error as SafeError).timeoutMs, timeoutMs);
  return true;
}

test("slow DNS plus stalled fetch: the fetch only gets what is left of the budget", async () => {
  const { lookup, calls } = delayedLookup(80, () => [PUBLIC_ADDRESS]);
  const fetchState = installStalledFetch();

  const startedAt = Date.now();
  await assert.rejects(
    safeOutboundFetch("https://slow-dns.example.test/models", {
      guard: "public-only",
      retry: false,
      timeoutMs: 100,
      dnsLookup: lookup,
    }),
    (error) => assertTimeout(error, 100)
  );
  const elapsed = Date.now() - startedAt;

  assert.equal(calls(), 1);
  assert.equal(fetchState.calls, 1);
  // Old behaviour: ~80ms lookup + full 100ms fetch = ~180ms. Shared budget: ~100ms.
  assert.ok(elapsed < 160, `expected the request to end near its 100ms budget, took ${elapsed}ms`);
});

test("a lookup that exhausts the budget rejects without ever calling fetch", async () => {
  // The lookup outlives the whole 100ms budget; its deadline fires first.
  const { lookup, calls } = delayedLookup(150, () => [PUBLIC_ADDRESS]);
  let fetchCalled = false;
  globalThis.fetch = (async () => {
    fetchCalled = true;
    return Response.json({ ok: true });
  }) as typeof fetch;

  const startedAt = Date.now();
  await assert.rejects(
    safeOutboundFetch("https://exhausted.example.test/models", {
      guard: "public-only",
      retry: { attempts: 3, backoffMs: [0], methods: ["GET"] },
      timeoutMs: 100,
      dnsLookup: lookup,
    }),
    (error) => {
      assertTimeout(error, 100);
      assert.equal((error as SafeError).attempts, 1);
      return true;
    }
  );
  const elapsed = Date.now() - startedAt;

  assert.equal(calls(), 1);
  assert.equal(fetchCalled, false);
  assert.ok(elapsed < 250, `expected rejection near the 100ms budget, took ${elapsed}ms`);
});

test("fast DNS to a public address: the fetch runs and returns 200", async () => {
  const { lookup, calls } = delayedLookup(0, () => [PUBLIC_ADDRESS]);
  const fetchState = installCountingFetch(() => Response.json({ ok: true }));

  const response = await safeOutboundFetch("https://fast.example.test/models", {
    guard: "public-only",
    retry: false,
    timeoutMs: 1000,
    dnsLookup: lookup,
  });

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true });
  assert.equal(calls(), 1);
  assert.equal(fetchState.calls, 1);
});

test("a name resolving to a private address is still blocked before fetch", async () => {
  const { lookup } = delayedLookup(0, () => [{ address: "10.0.0.5", family: 4 }]);
  const fetchState = installCountingFetch(() => Response.json({ ok: true }));

  await assert.rejects(
    safeOutboundFetch("https://internal.example.test/models", {
      guard: "public-only",
      retry: false,
      timeoutMs: 1000,
      dnsLookup: lookup,
    }),
    (error) => {
      assert.ok(error instanceof SafeOutboundFetchError);
      assert.equal((error as SafeError).code, "URL_GUARD_BLOCKED");
      return true;
    }
  );
  assert.equal(fetchState.calls, 0);
});

test("a pre-aborted signal rejects promptly without a lookup or fetch", async () => {
  const { lookup, calls } = delayedLookup(0, () => [PUBLIC_ADDRESS]);
  const fetchState = installCountingFetch(() => Response.json({ ok: true }));
  const controller = new AbortController();
  controller.abort();

  const startedAt = Date.now();
  await assert.rejects(
    safeOutboundFetch("https://aborted.example.test/models", {
      guard: "public-only",
      retry: { attempts: 3, backoffMs: [0], methods: ["GET"] },
      timeoutMs: 5000,
      dnsLookup: lookup,
      signal: controller.signal,
    }),
    (error) => {
      assert.ok(error instanceof SafeOutboundFetchError);
      assert.equal((error as SafeError).isRetryable, false);
      return true;
    }
  );

  assert.equal(calls(), 0);
  assert.equal(fetchState.calls, 0);
  assert.ok(Date.now() - startedAt < 1000);
});

test("an abort during the lookup stops the request before fetch", async () => {
  const { lookup, calls } = delayedLookup(2000, () => [PUBLIC_ADDRESS]);
  const fetchState = installCountingFetch(() => Response.json({ ok: true }));
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 20);

  const startedAt = Date.now();
  await assert.rejects(
    safeOutboundFetch("https://abort-mid-lookup.example.test/models", {
      guard: "public-only",
      retry: { attempts: 3, backoffMs: [0], methods: ["GET"] },
      timeoutMs: 5000,
      dnsLookup: lookup,
      signal: controller.signal,
    }),
    (error) => {
      assert.ok(error instanceof SafeOutboundFetchError);
      assert.equal((error as SafeError).isRetryable, false);
      assert.equal((error as SafeError).attempts, 1);
      return true;
    }
  );

  assert.equal(calls(), 1);
  assert.equal(fetchState.calls, 0);
  // Without the abort the lookup alone would take 2000ms.
  assert.ok(Date.now() - startedAt < 1000);
});

// Fail closed (#7430 follow-up): a lookup that fails never falls through to an unvalidated
// fetch, because the connect-time lookup could answer differently (a private address).
test("a failed lookup within budget fails closed without ever calling fetch", async () => {
  const { lookup, calls } = delayedLookup(10, () => {
    const error = Object.assign(new Error("getaddrinfo ENOTFOUND"), { code: "ENOTFOUND" });
    throw error;
  });
  const fetchState = installCountingFetch(() => Response.json({ ok: true }));

  await assert.rejects(
    safeOutboundFetch("https://unresolvable.example.test/models", {
      guard: "public-only",
      // ENOTFOUND is permanent: even an allowed retry must not run a second lookup.
      retry: { attempts: 3, backoffMs: [0], methods: ["GET"] },
      timeoutMs: 1000,
      dnsLookup: lookup,
    }),
    (error) => {
      assert.ok(error instanceof SafeOutboundFetchError);
      assert.equal((error as SafeError).code, "NETWORK_ERROR");
      assert.equal((error as SafeError).isRetryable, false);
      assert.equal((error as SafeError).attempts, 1);
      return true;
    }
  );

  assert.equal(calls(), 1);
  assert.equal(fetchState.calls, 0);
});

test("a failed lookup within budget fails closed and leaves a stalled fetch untouched", async () => {
  const { lookup, calls } = delayedLookup(80, () => {
    throw Object.assign(new Error("getaddrinfo EAI_AGAIN"), { code: "EAI_AGAIN" });
  });
  const fetchState = installStalledFetch();

  const startedAt = Date.now();
  await assert.rejects(
    safeOutboundFetch("https://unresolvable.example.test/models", {
      guard: "public-only",
      // EAI_AGAIN is transient, but a 50ms backoff does not fit in the ~20ms left after the
      // 80ms lookup, so the shared budget allows no second lookup.
      retry: { attempts: 3, backoffMs: [50], methods: ["GET"] },
      timeoutMs: 100,
      dnsLookup: lookup,
    }),
    (error) => {
      assert.ok(error instanceof SafeOutboundFetchError);
      assert.equal((error as SafeError).code, "NETWORK_ERROR");
      assert.equal((error as SafeError).isRetryable, true);
      return true;
    }
  );
  const elapsed = Date.now() - startedAt;

  assert.equal(calls(), 1);
  assert.equal(fetchState.calls, 0);
  assert.ok(elapsed < 160, `expected the request to end near its 100ms budget, took ${elapsed}ms`);
});

test("a transient lookup failure is retried within the shared budget, still fail-closed", async () => {
  const { lookup, calls } = delayedLookup(5, () => {
    throw Object.assign(new Error("getaddrinfo EAI_AGAIN"), { code: "EAI_AGAIN" });
  });
  const fetchState = installCountingFetch(() => Response.json({ ok: true }));

  await assert.rejects(
    safeOutboundFetch("https://flaky-dns.example.test/models", {
      guard: "public-only",
      retry: { attempts: 3, backoffMs: [10], methods: ["GET"] },
      timeoutMs: 2000,
      dnsLookup: lookup,
    }),
    (error) => {
      assert.ok(error instanceof SafeOutboundFetchError);
      assert.equal((error as SafeError).code, "NETWORK_ERROR");
      assert.equal((error as SafeError).attempts, 3);
      return true;
    }
  );

  assert.equal(calls(), 3);
  assert.equal(fetchState.calls, 0);
});

test("a transient lookup failure that recovers on retry lets the validated fetch run", async () => {
  let lookups = 0;
  const lookup = async () => {
    lookups += 1;
    if (lookups === 1) {
      throw Object.assign(new Error("getaddrinfo EAI_AGAIN"), { code: "EAI_AGAIN" });
    }
    return [PUBLIC_ADDRESS];
  };
  const fetchState = installCountingFetch(() => Response.json({ ok: true }));

  const response = await safeOutboundFetch("https://recovering-dns.example.test/models", {
    guard: "public-only",
    retry: { attempts: 2, backoffMs: [5], methods: ["GET"] },
    timeoutMs: 2000,
    dnsLookup: lookup,
  });

  assert.equal(response.status, 200);
  assert.equal(lookups, 2);
  assert.equal(fetchState.calls, 1);
});

test("retries stop at the deadline instead of sleeping past it", async () => {
  const fetchState = { calls: 0 };
  globalThis.fetch = (async () => {
    fetchState.calls += 1;
    throw new Error("socket hang up");
  }) as typeof fetch;

  const startedAt = Date.now();
  await assert.rejects(
    safeOutboundFetch("https://flaky.example.test/models", {
      retry: { attempts: 3, backoffMs: [500], methods: ["GET"] },
      timeoutMs: 100,
    }),
    (error) => {
      assert.ok(error instanceof SafeOutboundFetchError);
      assert.equal((error as SafeError).code, "NETWORK_ERROR");
      return true;
    }
  );

  // A 500ms backoff cannot fit in a 100ms budget, so there is no second attempt.
  assert.equal(fetchState.calls, 1);
  assert.ok(Date.now() - startedAt < 400);
});
