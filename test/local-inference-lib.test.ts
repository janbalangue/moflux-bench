import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  LOCAL_ENDPOINT,
  LOCAL_INFERENCE_SWEEP_NAME,
  LOCAL_OLLAMA_PORT,
  LOCAL_TYR_PORT,
  assertLocalUpstream,
  buildLocalChatBody,
  decodeTokensPerSecond,
  isLocalHostname,
  percentile,
  summarizeArm,
  warmupPairs,
} from "../demo/local-inference-lib.ts";
import type { ArmRecord } from "../demo/local-inference-lib.ts";

const refusal = (label: string, host: string) => ({
  message: `Refusing to run: ${label} points at ${host}, which is not a local address. ` +
    "The local inference benchmark has no spend guard because a self-hosted server has no " +
    "price; it therefore may not talk to a host that could bill you. Use npm run demo:openai " +
    "for a metered provider — it enforces a conservative worst-case cost against --max-usd.",
});

describe("local inference constants", () => {
  test("name the sweep, the ports the stack publishes and the one endpoint Ollama serves", () => {
    assert.deepEqual(
      [LOCAL_INFERENCE_SWEEP_NAME, LOCAL_OLLAMA_PORT, LOCAL_TYR_PORT, LOCAL_ENDPOINT],
      ["local-inference-compatibility", 11435, 18114, "/v1/chat/completions"],
    );
  });
});

describe("isLocalHostname", () => {
  test("loopback, private and link-local addresses, and names that cannot leave the machine or the LAN", () => {
    for (const host of [
      "localhost", "LOCALHOST", "host.docker.internal", "gateway.docker.internal", "ollama",
      "::1", "[::1]", "::", "fc00::1", "fd12:3456::1", "fe80::1", "febf::1",
      "10.0.0.1", "127.0.0.1", "169.254.1.1", "192.168.1.1", "172.16.0.1", "172.31.255.255",
      "printer.local", "svc.internal", "example", "my-host",
    ]) {
      assert.equal(isLocalHostname(host), true, host);
    }
  });

  test("anything that could be a public host is refused", () => {
    for (const host of [
      "fec0::1", "2001:db8::1", "::ffff:7f00:1", "172.32.0.1", "172.15.0.1", "8.8.8.8", "1.2.3", "1.2.3.4.5",
      "api.openai.com", "a.b", "256.1.1.1",
    ]) {
      assert.equal(isLocalHostname(host), false, host);
    }
  });

  test("a missing or non-text host is refused", () => {
    for (const host of ["", null, undefined, 5, {}]) assert.equal(isLocalHostname(host), false);
  });
});

describe("assertLocalUpstream", () => {
  test("returns the parsed URL of a local upstream", () => {
    assert.equal(assertLocalUpstream("http://127.0.0.1:11435/v1/chat/completions", "--direct-url").href, "http://127.0.0.1:11435/v1/chat/completions");
    assert.equal(assertLocalUpstream("https://ollama:11434", "--direct-url").href, "https://ollama:11434/");
    assert.equal(assertLocalUpstream("http://[::1]:8080/x", "--direct-url").href, "http://[::1]:8080/x");
    assert.equal(assertLocalUpstream("HTTP://LOCALHOST", "--direct-url").href, "http://localhost/");
    assert.equal(assertLocalUpstream("http://192.168.0.9:80", "--direct-url").href, "http://192.168.0.9/");
    assert.ok(assertLocalUpstream("http://printer.local", "--direct-url") instanceof URL);
  });

  test("refuses a host that could bill, naming the flag", () => {
    assert.throws(() => assertLocalUpstream("http://api.openai.com/v1", "--direct-url"), refusal("--direct-url", "api.openai.com"));
    assert.throws(() => assertLocalUpstream("https://8.8.8.8", "--direct-url"), refusal("--direct-url", "8.8.8.8"));
    assert.throws(() => assertLocalUpstream("https://api.openai.com", "--moflux-url"), refusal("--moflux-url", "api.openai.com"));
  });

  test("refuses what is not an http(s) URL", () => {
    assert.throws(() => assertLocalUpstream("ftp://localhost/file", "--direct-url"), { message: "--direct-url must be an http(s) URL, got ftp:" });
    assert.throws(() => assertLocalUpstream("file:///etc/hosts", "--direct-url"), { message: "--direct-url must be an http(s) URL, got file:" });
    assert.throws(() => assertLocalUpstream("not a url", "--direct-url"), { message: "--direct-url is not a valid URL: not a url" });
    assert.throws(() => assertLocalUpstream("", "--direct-url"), { message: "--direct-url is not a valid URL: " });
  });
});

describe("buildLocalChatBody", () => {
  const request = { model: "m", prompt: "p", maxOutputTokens: 9 };
  const streamed = {
    model: "m", messages: [{ role: "user", content: "p" }], stream: true, stream_options: { include_usage: true },
    max_tokens: 9, temperature: 0,
  };

  test("a streamed request asks for usage and carries the pair's seed", () => {
    const body = buildLocalChatBody({ ...request, seed: 7 });
    assert.deepEqual(body, { ...streamed, seed: 7 });
    assert.deepEqual(Object.keys(body), ["model", "messages", "stream", "stream_options", "max_tokens", "temperature", "seed"]);
    assert.deepEqual(buildLocalChatBody({ ...request, seed: -3, stream: true }), { ...streamed, seed: -3 });
  });

  test("a seed that is not a safe integer is left out", () => {
    for (const seed of [7.5, null, undefined, 2 ** 53]) {
      const body = buildLocalChatBody({ ...request, seed });
      assert.deepEqual(body, streamed);
      assert.equal("seed" in body, false);
    }
    assert.deepEqual(buildLocalChatBody(request), streamed);
  });

  test("a request that does not stream asks for no usage frame", () => {
    const body = buildLocalChatBody({ ...request, seed: 0, stream: false });
    assert.deepEqual(body, { model: "m", messages: [{ role: "user", content: "p" }], stream: false, max_tokens: 9, temperature: 0, seed: 0 });
    assert.deepEqual(Object.keys(body), ["model", "messages", "stream", "max_tokens", "temperature", "seed"]);
  });
});

describe("percentile", () => {
  test("is the nearest rank, rounded to two places", () => {
    assert.equal(percentile([1, 2, 3, 4, 5], 0.5), 3);
    assert.equal(percentile([10, 20], 0.95), 20);
    assert.equal(percentile([1.005, 2.675], 0.5), 1);
    assert.equal(percentile([1.005, 2.675], 1), 2.67);
  });

  test("ignores what is not a finite number, and has no answer for nothing", () => {
    assert.equal(percentile([5, NaN, null, "7", undefined, 1, Infinity, -Infinity, 2.345678], 0.5), 2.35);
    assert.equal(percentile([], 0.5), null);
    assert.equal(percentile([null, "7"], 0.5), null);
  });

  test("clamps a rank outside the series", () => {
    assert.deepEqual([0, 1, 2, -1].map((q) => percentile([3, 1, 2], q)), [1, 3, 3, 1]);
  });
});

describe("per-arm aggregation", () => {
  const records: ArmRecord[] = [
    { ok: true, ttftMs: 100, latencyMs: 600, promptTokens: 20, completionTokens: 50 },
    { ok: true, ttftMs: 150, latencyMs: 900, promptTokens: 25, completionTokens: 75 },
    { ok: false, ttftMs: null, latencyMs: 50, promptTokens: 0, completionTokens: 0 },
    { ok: true, ttftMs: null, latencyMs: 400, promptTokens: null, completionTokens: 40 },
    { ok: true, ttftMs: 200, latencyMs: 200, completionTokens: 10 },
    { ok: true, ttftMs: 10, completionTokens: 10 },
    { ok: true, ttftMs: 1, latencyMs: 2, completionTokens: 0 },
    { ok: true, ttftMs: 5, latencyMs: 105, completionTokens: NaN },
    {},
  ];

  test("summarizeArm counts every request and sums tokens over the successes", () => {
    assert.deepEqual(summarizeArm(records), {
      requests: 9,
      success: 7,
      failures: 2,
      successRate: 0.7778,
      ttftMs: { p50: 10, p95: 200 },
      latencyMs: { p50: 200, p95: 900 },
      promptTokens: 45,
      completionTokens: 185,
    });
    assert.deepEqual(summarizeArm(records.slice(0, 2)), {
      requests: 2, success: 2, failures: 0, successRate: 1,
      ttftMs: { p50: 100, p95: 150 }, latencyMs: { p50: 600, p95: 900 }, promptTokens: 45, completionTokens: 125,
    });
  });

  test("summarizeArm of no successes has no percentiles", () => {
    const empty = { ttftMs: { p50: null, p95: null }, latencyMs: { p50: null, p95: null }, promptTokens: 0, completionTokens: 0 };
    assert.deepEqual(summarizeArm([]), { requests: 0, success: 0, failures: 0, successRate: 0, ...empty });
    assert.deepEqual(summarizeArm(records.slice(2, 3)), { requests: 1, success: 0, failures: 1, successRate: 0, ...empty });
  });

  test("decodeTokensPerSecond is the median rate after the first token", () => {
    // 50 tokens in 500 ms, 75 in 750 ms and 40 in 400 ms are each 100 tokens per second.
    assert.equal(decodeTokensPerSecond(records), 100);
    assert.equal(decodeTokensPerSecond(records.slice(0, 2)), 100);
    assert.equal(decodeTokensPerSecond([{ ok: true, ttftMs: 100, latencyMs: 300, completionTokens: 10 }]), 50);
  });

  test("decodeTokensPerSecond has no answer without a success that decoded something", () => {
    assert.equal(decodeTokensPerSecond([]), null);
    assert.equal(decodeTokensPerSecond(records.slice(2, 3)), null);
    // No decode time, no latency, no tokens, a token count that is not a number.
    assert.equal(decodeTokensPerSecond(records.slice(4)), null);
  });
});

describe("warmupPairs", () => {
  test("is the estimator's sample count, and at least one", () => {
    assert.deepEqual([warmupPairs(), warmupPairs(0), warmupPairs(-3), warmupPairs(12), warmupPairs(undefined), warmupPairs(2.5)], [5, 1, 1, 12, 5, 2.5]);
  });
});
