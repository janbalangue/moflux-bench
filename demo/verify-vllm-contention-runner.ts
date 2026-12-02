/**
 * Part of demo/verify-vllm-contention.ts: the Compose files and the runner's
 * source, its dry runs, and the request the load generator sends to vLLM.
 */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { vllmApiKeyArgument } from "./vllm-contention-lib.ts";
import { vllmArmDescription, vllmSweepNameFor } from "./vllm-policy-lib.ts";
import { vllmAdmissionBoundaryCheck } from "./vllm-sweep-proof-lib.ts";

/** Runs the checks against the repository at `ROOT`. It starts a local stand-in for vLLM and the real load generator. */
export async function checkRunnerAndRequestShape(ROOT: string): Promise<void> {
  const compose = readFileSync(path.join(ROOT, "demo/vllm/compose.yaml"), "utf8");
  for (const required of [
    "${MOFLUX_VLLM_IMAGE:?Set MOFLUX_VLLM_IMAGE}",
    "--scheduling-policy",
    "--max-num-seqs",
    '"4"',
    "--no-enable-prefix-caching",
    'device_ids: ["${MOFLUX_VLLM_GPU_DEVICE:-0}"]',
    "capabilities: [gpu]",
    "moflux-bench-vllm-hf-cache",
    "HF_TOKEN: ${HF_TOKEN:-}",
  ]) assert.ok(compose.includes(required), `compose missing ${required}`);
  const metalCompose = readFileSync(path.join(ROOT, "demo/vllm/compose-metal.yaml"), "utf8");
  assert.equal(/^  vllm:/mu.test(metalCompose), false, "Metal Compose must not start a CUDA vLLM service");
  assert.ok(metalCompose.includes("./tyr-static-metal.yaml"));
  assert.ok(metalCompose.includes("./tyr-moflux-metal.yaml"));
  const runner = readFileSync(path.join(ROOT, "demo/vllm-contention.mjs"), "utf8");
  assert.ok(
    runner.includes('["serve", "--help=all"]'),
    "Metal capability detection must request vLLM's exhaustive grouped help",
  );
  assert.equal(
    runner.includes('["serve", "--help"]'),
    false,
    "plain vLLM help omits required engine options in current releases",
  );
  assert.ok(
    runner.includes("vllmApiKeyArgument(VLLM_API_KEY)"),
    "Metal must bind the API key in one argv token",
  );
  assert.equal(
    runner.includes('"--api-key", VLLM_API_KEY'),
    false,
    "a dash-prefixed API key must not be parsed as another CLI option",
  );
  assert.ok(
    runner.includes("workload: WORKLOAD"),
    "the proof must validate fixed token totals against the selected backend workload",
  );
  assert.ok(
    runner.includes("await readMetalProcessTree()"),
    "Metal process sampling must not block the evidence loop with spawnSync",
  );
  assert.equal(
    runner.includes('runCommand("ps"'),
    false,
    "Metal process sampling must not use the synchronous command helper",
  );
  assert.ok(
    runner.includes("fetchTextFresh("),
    "vLLM metrics must use a fresh connection across recreated native servers",
  );
  assert.ok(
    runner.includes("env.HF_TOKEN || env.HUGGING_FACE_HUB_TOKEN"),
    "the runner must honor Hugging Face's current HF_TOKEN variable",
  );
  assert.ok(
    runner.includes("vllmSweepNameFor(OPT.backend, WORKLOAD, OPT.policyProfile)") &&
      runner.includes("vllmArmDescription(id, POLICY)"),
    "the selected policy profile must choose the corpus and describe the lending arm",
  );
  const planRun = (...extra: string[]) => spawnSync(process.execPath, [
    path.join(ROOT, "demo/vllm-contention.mjs"),
    "--backend=metal",
    "--dry-run",
    ...extra,
  ], { cwd: ROOT, encoding: "utf8", env: { ...process.env, MOFLUX_BENCH_RESULTS_DIR: "" } });
  const unlent2Plan = planRun("--workload=metal-long-context-v1", "--policy-profile=unlent-concurrency-2");
  assert.equal(unlent2Plan.status, 0, unlent2Plan.stderr);
  assert.match(unlent2Plan.stdout, /results\/runs\/vllm-metal-long-context-unlent-concurrency-2\//u);
  assert.match(unlent2Plan.stdout, /'unlent-concurrency-2' │ 2 /u);
  const refusedPlan = planRun("--policy-profile=unlent-concurrency-2");
  assert.equal(refusedPlan.status, 1);
  assert.match(refusedPlan.stderr, /runs only with --workload=metal-long-context-v1/u);
  const boundary8Plan = planRun("--workload=metal-long-context-v1", "--policy-profile=admission-8-unlent-2");
  assert.equal(boundary8Plan.status, 0, boundary8Plan.stderr);
  assert.match(boundary8Plan.stdout, /results\/runs\/vllm-metal-long-context-admission-8-unlent-2\//u);
  assert.match(boundary8Plan.stdout, /'admission-8-unlent-2' +│ 2 +│ 8 +│ '6\/2' /u);
  const boundary8Availability = planRun(
    "--workload=metal-long-context-v1",
    "--policy-profile=admission-8-unlent-2",
    "--backend-availability",
  );
  assert.equal(boundary8Availability.status, 1);
  assert.match(boundary8Availability.stderr, /preregistered without --backend-availability/u);
  assert.ok(
    runner.includes("vllmAdmissionBoundaryCheck({ rows, seeds: OPT.seeds, policy: POLICY })"),
    "the summary must report the boundary manipulation check",
  );
  for (const config of ["tyr-static-metal.yaml", "tyr-moflux-metal.yaml"]) {
    const text = readFileSync(path.join(ROOT, "demo/vllm", config), "utf8");
    assert.ok(text.includes("baseUrl: http://host.docker.internal:18000"));
  }

  // End-to-end request-shape check: the generic load generator must add vLLM's
  // extensions only when explicitly requested.
  const temp = mkdtempSync(path.join(tmpdir(), "moflux-vllm-loadgen-"));
  const bodies: Record<string, unknown>[] = [];
  const authorizationHeaders: (string | null)[] = [];
  let responseMode = "success";
  const server = createServer((request, response) => {
    let raw = "";
    request.setEncoding("utf8");
    request.on("data", (chunk) => { raw += chunk; });
    request.on("end", () => {
      bodies.push(JSON.parse(raw));
      authorizationHeaders.push(request.headers.authorization ?? null);
      if (responseMode === "http-error") {
        response.writeHead(422, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: { message: "unsupported request field" } }));
        return;
      }
      response.writeHead(200, { "content-type": "text/event-stream" });
      if (responseMode === "stream-error") {
        response.end(
          'data: {"error":{"message":"min_tokens is unsupported","type":"invalid_request_error"}}\n\n' +
          "data: [DONE]\n\n",
        );
        return;
      }
      response.end(
        'data: {"choices":[{"delta":{"content":"ok"}}]}\n\n' +
        'data: {"choices":[],"usage":{"prompt_tokens":1,"completion_tokens":3,"total_tokens":4}}\n\n' +
        "data: [DONE]\n\n",
      );
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const { port } = address;

  async function runFixtureLoadgen(name: string, extraArgs: string[] = []) {
    const outFile = path.join(temp, `${name}.json`);
    const child = spawn(process.execPath, [
      path.join(ROOT, "load/loadgen.ts"),
      `--targets=http://127.0.0.1:${port}`,
      "--provider-api=openai",
      "--provider-api-key=local-vllm-test-key",
      "--duration-ms=400",
      "--interactive-rps=50",
      "--interactive-input-chars=10",
      "--interactive-max-tokens=3",
      "--batch-start-ms=5000",
      "--batch-duration-ms=0",
      "--batch-rps=0",
      "--max-attempts=1",
      "--backoff-base-ms=1",
      "--interactive-priority=0",
      "--batch-priority=10",
      "--force-output-length=true",
      "--metrics-port=0",
      "--drain-idle-ms=1000",
      "--drain-max-ms=5000",
      ...extraArgs,
      `--out=${outFile}`,
    ], { stdio: ["ignore", "pipe", "pipe"] });
    let childOutput = "";
    child.stdout.on("data", (chunk) => { childOutput += chunk; });
    child.stderr.on("data", (chunk) => { childOutput += chunk; });
    const code = await new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
    return { code, childOutput, summary: JSON.parse(readFileSync(outFile, "utf8")) };
  }

  try {
    let bodyStart = bodies.length;
    const cuda = await runFixtureLoadgen("cuda");
    assert.equal(cuda.code, 0, cuda.childOutput);
    const cudaBodies = bodies.slice(bodyStart);
    assert.ok(cudaBodies.length > 0, "load generator issued no CUDA-shaped request");
    for (const body of cudaBodies) {
      assert.equal(body.priority, 0);
      assert.equal(body.ignore_eos, true);
      assert.equal(body.min_tokens, body.max_tokens);
    }
    assert.equal(cuda.summary.config.fixedOutputMinTokens, true);

    bodyStart = bodies.length;
    const metal = await runFixtureLoadgen("metal", ["--fixed-output-min-tokens=false"]);
    assert.equal(metal.code, 0, metal.childOutput);
    const metalBodies = bodies.slice(bodyStart);
    assert.ok(metalBodies.length > 0, "load generator issued no Metal-shaped request");
    for (const body of metalBodies) {
      assert.equal(body.ignore_eos, true);
      assert.equal(Object.hasOwn(body, "min_tokens"), false);
    }
    assert.equal(metal.summary.config.fixedOutputMinTokens, false);
    assert.ok(metal.summary.classes.interactive.outputTokens > 0);

    responseMode = "stream-error";
    const streamError = await runFixtureLoadgen("stream-error", ["--fixed-output-min-tokens=false"]);
    assert.equal(streamError.code, 0, streamError.childOutput);
    assert.equal(streamError.summary.classes.interactive.success, 0);
    assert.ok(streamError.summary.classes.interactive.requestError > 0);
    assert.ok(streamError.summary.classes.interactive.requestErrorReasons.stream_error > 0);
    assert.match(
      streamError.summary.classes.interactive.requestErrorSnapshots[0].body,
      /min_tokens is unsupported/u,
    );

    responseMode = "http-error";
    const httpError = await runFixtureLoadgen("http-error", ["--fixed-output-min-tokens=false"]);
    assert.equal(httpError.code, 0, httpError.childOutput);
    assert.equal(httpError.summary.classes.interactive.success, 0);
    assert.ok(httpError.summary.classes.interactive.requestErrorReasons.http_422 > 0);

    assert.ok(authorizationHeaders.every((value) => value === "Bearer local-vllm-test-key"));
    for (const result of [cuda, metal, streamError, httpError]) {
      assert.equal(result.summary.config.interactivePriority, 0);
      assert.equal(result.summary.config.batchPriority, 10);
      assert.equal(result.summary.config.forceOutputLength, true);
      assert.equal(result.summary.config.providerCredentialConfigured, true);
      assert.equal(JSON.stringify(result.summary).includes("local-vllm-test-key"), false);
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
    rmSync(temp, { recursive: true, force: true });
  }
}
