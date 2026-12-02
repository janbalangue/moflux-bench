import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { attemptBody, attemptHeaders, prompt, requestBody } from "../load/request-body-lib.ts";
import { configFrom, entry } from "./support.ts";

describe("prompt", () => {
  test("is exactly the requested length, built from the filler sentence", () => {
    assert.equal(prompt(0), "");
    assert.equal(prompt(9), "The quick");
    assert.equal(prompt(45), "The quick brown fox jumps over the lazy dog. ");
    assert.equal(prompt(1200).length, 1200);
    assert.ok(prompt(100).startsWith("The quick brown fox jumps over the lazy dog. The quick brown fox"));
  });
});

// The expected bodies are what the JavaScript load generator sent at v0.54.0,
// byte for byte, apart from the prompt text.
describe("requestBody and attemptBody", () => {
  const withPrompt = (body: object) => JSON.stringify(body).replace(/"content":"[^"]*"/, '"content":"<prompt>"');

  test("OpenAI: usage is requested and the replay seed is a top-level field", () => {
    const config = configFrom("--interactive-max-tokens=40", "--interactive-input-chars=300");
    const base = requestBody(config, entry("interactive-1"));
    assert.equal(base.messages[0].content.length, 300);
    assert.equal(
      withPrompt(attemptBody(config, base, 1764264247, null)),
      '{"model":"sim-model-interactive","stream":true,"stream_options":{"include_usage":true},"max_tokens":40,' +
        '"messages":[{"role":"user","content":"<prompt>"}],"seed":1764264247}',
    );
  });

  test("Anthropic: no stream options, and the replay key travels in metadata", () => {
    const config = configFrom("--provider-api=anthropic");
    const base = requestBody(config, entry("interactive-1", "interactive", { maxTokens: 46 }));
    assert.equal(base.messages[0].content.length, 1200);
    assert.equal(
      withPrompt(attemptBody(config, base, 1190948725, { requestId: "ignored for Anthropic" })),
      '{"model":"sim-model-interactive","stream":true,"max_tokens":46,' +
        '"messages":[{"role":"user","content":"<prompt>"}],"metadata":{"user_id":"moflux-bench:1190948725"}}',
    );
  });

  test("OpenAI options: fixed output, priority, temperature and the attempt's request id", () => {
    const config = configFrom("--force-output-length", "--fixed-output-min-tokens=false", "--interactive-priority=1",
      "--batch-priority=9", "--temperature=0", "--batch-max-tokens=80", "--batch-input-chars=900", "--backend-availability");
    const base = requestBody(config, entry("batch-1", "batch"));
    assert.equal(base.messages[0].content.length, 900);
    assert.equal(
      withPrompt(attemptBody(config, base, 100813682, { requestId: "moflux-bench-batch-1-a1" })),
      '{"model":"sim-model-batch","stream":true,"stream_options":{"include_usage":true},"max_tokens":80,"ignore_eos":true,' +
        '"priority":9,"temperature":0,"messages":[{"role":"user","content":"<prompt>"}],"seed":100813682,' +
        '"request_id":"moflux-bench-batch-1-a1"}',
    );
  });

  test("fixed output sends min_tokens equal to max_tokens unless told not to", () => {
    const config = configFrom("--force-output-length", "--interactive-max-tokens=64");
    assert.equal(
      withPrompt(requestBody(config, entry("interactive-2"))),
      '{"model":"sim-model-interactive","stream":true,"stream_options":{"include_usage":true},"max_tokens":64,' +
        '"ignore_eos":true,"min_tokens":64,"messages":[{"role":"user","content":"<prompt>"}]}',
    );
    const sized = requestBody(config, entry("interactive-3", "interactive", { maxTokens: 12, inputChars: 77 }));
    assert.equal(sized.max_tokens, 12);
    assert.equal(sized.min_tokens, 12);
    assert.equal(sized.messages[0].content.length, 77);
  });

  test("a per-request size overrides the class constant, for either class", () => {
    const config = configFrom();
    assert.equal(requestBody(config, entry("batch-9", "batch")).max_tokens, 4000);
    assert.equal(requestBody(config, entry("batch-9", "batch")).messages[0].content.length, 40000);
    const sized = requestBody(config, entry("batch-9", "batch", { maxTokens: 5, inputChars: 6 }));
    assert.equal(sized.max_tokens, 5);
    assert.equal(sized.messages[0].content, "The qu");
    assert.equal(sized.model, "sim-model-batch");
  });

  test("the vLLM extensions are never sent to Anthropic", () => {
    const config = { ...configFrom("--force-output-length", "--interactive-priority=1"), providerApi: "anthropic" };
    const body = requestBody(config, entry("interactive-1"));
    assert.equal(Object.hasOwn(body, "ignore_eos"), false);
    assert.equal(Object.hasOwn(body, "priority"), false);
    assert.equal(Object.hasOwn(body, "stream_options"), false);
  });
});

describe("attemptHeaders", () => {
  test("OpenAI: priority by class and the request's identity", () => {
    assert.deepEqual(Object.entries(attemptHeaders(configFrom(), entry("interactive-1"), 0)), [
      ["content-type", "application/json"],
      ["x-priority", "high"],
      ["x-bench-request-id", "interactive-1"],
      ["x-bench-attempt", "1"],
    ]);
    assert.equal(attemptHeaders(configFrom(), entry("batch-3", "batch"), 2)["x-priority"], "normal");
    assert.equal(attemptHeaders(configFrom(), entry("batch-3", "batch"), 2)["x-bench-attempt"], "3");
  });

  test("Anthropic: the version and a local key, then the class identity token", () => {
    const config = configFrom("--provider-api=anthropic", "--interactive-identity-token=tok-interactive-secret",
      "--batch-identity-token=tok-batch-secret");
    assert.deepEqual(Object.entries(attemptHeaders(config, entry("interactive-1"), 0)), [
      ["content-type", "application/json"],
      ["anthropic-version", "2023-06-01"],
      ["x-api-key", "benchmark-local"],
      ["x-priority", "high"],
      ["x-tyr-identity-token", "Bearer tok-interactive-secret"],
      ["x-bench-request-id", "interactive-1"],
      ["x-bench-attempt", "1"],
    ]);
    assert.equal(attemptHeaders(config, entry("batch-1", "batch"), 0)["x-tyr-identity-token"], "Bearer tok-batch-secret");
  });

  test("a provider key is sent as a bearer credential", () => {
    assert.deepEqual(Object.entries(attemptHeaders(configFrom("--provider-api-key=sk-local-provider-key"), entry("batch-1", "batch"), 0)), [
      ["content-type", "application/json"],
      ["authorization", "Bearer sk-local-provider-key"],
      ["x-priority", "normal"],
      ["x-bench-request-id", "batch-1"],
      ["x-bench-attempt", "1"],
    ]);
  });
});
