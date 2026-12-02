import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { loadgenConfig, parseArgs, providerPath, validateLoadgenConfig } from "../load/loadgen-config-lib.ts";
import { configFrom } from "./support.ts";

describe("parseArgs", () => {
  test("reads --name=value pairs and bare flags", () => {
    const args = parseArgs(["--seed=7", "--emit-phase-samples", "--targets=http://a:1,http://b:2", "--note=a=b", "positional", "-x"]);
    assert.deepEqual([...args], [
      ["seed", "7"],
      ["emit-phase-samples", "true"],
      ["targets", "http://a:1,http://b:2"],
      ["note", "a=b"],
    ]);
  });

  test("the last occurrence of a flag wins", () => {
    assert.equal(parseArgs(["--seed=1", "--seed=2"]).get("seed"), "2");
  });
});

describe("loadgenConfig", () => {
  test("applies the documented defaults, in the order a summary echoes them", () => {
    assert.deepEqual(loadgenConfig(new Map()), {
      targets: ["http://127.0.0.1:8100"],
      interactiveTargets: ["http://127.0.0.1:8100"],
      batchTargets: ["http://127.0.0.1:8100"],
      interactiveIdentityToken: "",
      batchIdentityToken: "",
      providerApiKey: "",
      metricsPort: 8200,
      metricsRelayUrl: "",
      metricsPushIntervalMs: 1000,
      metricsRelayRequired: false,
      armLabel: "unknown",
      providerApi: "openai",
      durationMs: 60000,
      seed: 1,
      interactiveModel: "sim-model-interactive",
      batchModel: "sim-model-batch",
      interactiveRps: 12,
      interactiveInputChars: 1200,
      sizeDistribution: "uniform",
      interactiveSizeSigma: 0.75,
      batchSizeSigma: 0,
      interactiveMaxTokens: 400,
      interactiveStartMs: 0,
      interactiveDurationMs: 60000,
      interactiveResumeStartMs: 0,
      interactiveResumeDurationMs: 0,
      interactiveResumeRps: 0,
      batchStartMs: 20000,
      batchDurationMs: 25000,
      batchRps: 6,
      batchInputChars: 40000,
      batchMaxTokens: 4000,
      maxAttempts: 4,
      backoffBaseMs: 250,
      honorRetryHints: true,
      inFlightCeiling: 3000,
      drainIdleMs: 20000,
      drainMaxMs: 180000,
      drainTimeoutMode: "fail",
      windowMs: 30000,
      temperature: null,
      interactivePriority: null,
      batchPriority: null,
      forceOutputLength: false,
      fixedOutputMinTokens: true,
      emitPhaseSamples: false,
      backendAvailability: false,
      traceFile: "",
      traceOut: "",
      out: "",
    });
    assert.deepEqual(Object.keys(loadgenConfig(new Map())).slice(0, 6), [
      "targets", "interactiveTargets", "batchTargets", "interactiveIdentityToken", "batchIdentityToken", "providerApiKey",
    ]);
    assert.equal(Object.isFrozen(loadgenConfig(new Map())), true);
  });

  test("class target lists fall back to --targets and drop empty items", () => {
    const config = configFrom("--targets=http://a:1,,http://b:2", "--batch-targets=http://c:3");
    assert.deepEqual(config.targets, ["http://a:1", "http://b:2"]);
    assert.deepEqual(config.interactiveTargets, ["http://a:1", "http://b:2"]);
    assert.deepEqual(config.batchTargets, ["http://c:3"]);
  });

  test("the first interactive window defaults to the whole run", () => {
    assert.equal(configFrom("--duration-ms=45000").interactiveDurationMs, 45000);
    assert.equal(configFrom("--duration-ms=45000", "--interactive-duration-ms=9000").interactiveDurationMs, 9000);
  });

  test("numbers, booleans and optional numbers are parsed from their flags", () => {
    const config = configFrom("--seed=9", "--temperature=0", "--interactive-priority=1", "--batch-priority=-2",
      "--honor-retry-hints=false", "--fixed-output-min-tokens=false", "--force-output-length", "--backend-availability=true",
      "--size-distribution=lognormal", "--provider-api-key=k");
    assert.equal(config.seed, 9);
    assert.equal(config.temperature, 0);
    assert.equal(config.interactivePriority, 1);
    assert.equal(config.batchPriority, -2);
    assert.equal(config.honorRetryHints, false);
    assert.equal(config.fixedOutputMinTokens, false);
    assert.equal(config.forceOutputLength, true);
    assert.equal(config.backendAvailability, true);
    assert.equal(config.sizeDistribution, "lognormal");
    assert.equal(config.providerApiKey, "k");
    assert.ok(Number.isNaN(configFrom("--temperature=warm").temperature));
  });

  test("the burst-recovery options appear only when one of them is given", () => {
    assert.equal(Object.hasOwn(configFrom(), "burstRecoveryProtocol"), false);
    assert.equal(Object.hasOwn(configFrom(), "burstSetupReadinessUrl"), false);
    const config = configFrom("--burst-recovery-protocol=burst-recovery-v4");
    assert.equal(config.burstRecoveryProtocol, "burst-recovery-v4");
    assert.equal(config.burstSetupReadinessUrl, "");
    const keys = Object.keys(config);
    assert.deepEqual(keys.slice(keys.indexOf("backendAvailability")), [
      "backendAvailability", "burstRecoveryProtocol", "burstSetupReadinessUrl", "traceFile", "traceOut", "out",
    ]);
  });
});

describe("validateLoadgenConfig", () => {
  test("accepts the defaults and a well-formed resume window", () => {
    assert.doesNotThrow(() => validateLoadgenConfig(configFrom()));
    assert.doesNotThrow(() => validateLoadgenConfig(configFrom("--duration-ms=1000", "--interactive-duration-ms=300",
      "--interactive-resume-start-ms=600", "--interactive-resume-duration-ms=200", "--interactive-resume-rps=3")));
    assert.doesNotThrow(() => validateLoadgenConfig(configFrom("--provider-api=anthropic", "--temperature=0.5")));
  });

  test("names the first option it cannot run with", () => {
    const rejected: [string[], RegExp][] = [
      [["--targets="], /^Error: interactive and batch target lists must both be non-empty$/],
      [["--batch-targets="], /interactive and batch target lists must both be non-empty/],
      [["--provider-api=cohere"], /^Error: --provider-api must be openai or anthropic$/],
      [["--temperature=warm"], /^Error: --temperature must be a finite number when it is set$/],
      [["--drain-timeout-mode=ignore"], /^Error: --drain-timeout-mode must be fail or censor$/],
      [["--interactive-priority=1.5"], /^Error: --interactive-priority must be a safe integer when supplied$/],
      [["--batch-priority=x"], /^Error: --batch-priority must be a safe integer when supplied$/],
      [["--provider-api=anthropic", "--force-output-length"], /require --provider-api=openai$/],
      [["--provider-api=anthropic", "--interactive-priority=1"], /require --provider-api=openai$/],
      [["--provider-api=anthropic", "--batch-priority=1"], /require --provider-api=openai$/],
      [["--provider-api=anthropic", "--provider-api-key=k"], /^Error: vLLM priority, fixed-output, and provider API-key options require --provider-api=openai$/],
      [["--interactive-resume-rps=2", "--interactive-resume-start-ms=100"],
        /^Error: --interactive-resume-start-ms \(100\) must be at or after the end of the first interactive window \(60000\)$/],
      [["--interactive-resume-rps=2", "--interactive-duration-ms=100", "--interactive-resume-start-ms=200"],
        /^Error: the interactive resume window must have positive duration inside the run$/],
      [["--interactive-resume-rps=2", "--interactive-duration-ms=100", "--interactive-resume-start-ms=99000",
        "--interactive-resume-duration-ms=5"], /the interactive resume window must have positive duration inside the run/],
    ];
    for (const [flags, message] of rejected) {
      assert.throws(() => validateLoadgenConfig(configFrom(...flags)), message, flags.join(" "));
    }
  });

  test("checks the target lists before anything else", () => {
    assert.throws(() => validateLoadgenConfig(configFrom("--targets=", "--provider-api=cohere")), /target lists/);
  });
});

describe("providerPath", () => {
  test("is the messages endpoint for Anthropic and chat completions otherwise", () => {
    assert.equal(providerPath({ providerApi: "anthropic" }), "/v1/messages");
    assert.equal(providerPath({ providerApi: "openai" }), "/v1/chat/completions");
  });
});
