/**
 * Part of demo/verify-local-contention.ts: credentials that outlive a long sweep, the
 * publication of a sweep's evidence, and the runner's command line.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  IDENTITY_REFRESH_SKEW_SECONDS,
  IDENTITY_TOKEN_TTL_SECONDS,
  startIdentityFixture,
  tokenFingerprint,
} from "./identity-fixture-lib.ts";
import { REVIEWED_EVIDENCE, isReviewedEvidence } from "./evidence-paths-lib.ts";
import {
  CONTENTION_WORKLOAD,
  EVIDENCE_LIMITS,
  LOCAL_CONTENTION_SWEEP_NAME,
} from "./local-contention-lib.ts";
import { publishRun } from "./publish-evidence-lib.ts";
import type { localContentionProof } from "./local-contention-sweep-proof-lib.ts";
import type { RequestTrace } from "../types/trace.ts";

export async function checkCredentialsPublicationAndCli({ ROOT, runnerSource, traceA, passingProof }: {
  ROOT: string;
  /** The text of demo/local-contention.ts and of the libraries its code is split into. */
  runnerSource: string;
  traceA: RequestTrace;
  passingProof: ReturnType<typeof localContentionProof>;
}) {
  // ---------------------------------------------------------------------------
  // Credentials survive a sweep longer than one token lifetime
  //
  // 0.33.2's five-seed run died in seed 5's MoFlux warm-up on HTTP 401. The
  // fixture minted once at t=0 with a one-hour expiry and the sweep reached seed
  // 5 at 64 minutes. The fix is re-minting on access, not a longer guess: a fixed
  // lifetime only moves the cliff to whichever sweep outgrows it next.
  // ---------------------------------------------------------------------------

  const identityTemp = mkdtempSync(path.join(os.tmpdir(), "moflux-contention-identity-"));
  try {
    const decodeClaims = (token: string) =>
      JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8"));

    // A short-lived fixture stands in for a long sweep: the same crossing, in
    // seconds rather than in an hour of wall clock.
    const shortLived = await startIdentityFixture(identityTemp, {
      port: 0,
      tokenTtlSeconds: 4,
      refreshSkewSeconds: 2,
    });
    try {
      const first = shortLived.tokens.premium;
      const firstState = shortLived.credentialState("premium");
      assert.equal(firstState.mintCount, 1);
      assert.equal(firstState.expired, false);
      assert.equal(firstState.fingerprint, tokenFingerprint(first));
      assert.ok(firstState.expiresInMs > 0);
      // The diagnostic is publishable: it identifies the credential and never
      // carries it.
      assert.equal(Object.values(firstState).includes(first), false);
      assert.ok(!JSON.stringify(firstState).includes(first));

      // Reading again well inside the lifetime must not churn the credential.
      assert.equal(shortLived.tokens.premium, first, "a valid token is reused, not re-minted");
      assert.equal(shortLived.credentialState("premium").mintCount, 1);

      await new Promise((resolve) => setTimeout(resolve, 2_600));
      const second = shortLived.tokens.premium;
      assert.notEqual(second, first, "a token approaching expiry must be replaced before it is used");
      assert.equal(shortLived.credentialState("premium").mintCount, 2);
      assert.equal(shortLived.credentialState("premium").lastMintReason, "expiry-approaching");
      assert.ok(
        decodeClaims(second).exp > decodeClaims(first).exp,
        "the replacement must outlive the token it replaced",
      );
      // Claims are stable across a re-mint: the same identity, not a new one.
      assert.equal(decodeClaims(second).tenant_id, decodeClaims(first).tenant_id);
      assert.equal(decodeClaims(second).sub, decodeClaims(first).sub);
      assert.deepEqual(decodeClaims(second).roles, decodeClaims(first).roles);

      // Every identity the contention benchmark uses is covered, including the
      // operator credential the /stats sampler carries for the whole sweep.
      for (const name of ["premium", "noisy", "operator"]) {
        assert.equal(typeof shortLived.tokens[name], "string");
        assert.equal(shortLived.credentialState(name).expired, false);
      }

      // An explicit refresh is available for a caller that has just been told its
      // token was refused, and it records why.
      const beforeForce = shortLived.credentialState("noisy");
      const forced = shortLived.refresh("noisy", "http-401-during-warmup");
      assert.equal(forced.lastMintReason, "http-401-during-warmup");
      assert.equal(forced.mintCount, beforeForce.mintCount + 1);
      assert.notEqual(forced.fingerprint, beforeForce.fingerprint);
    } finally {
      await shortLived.close();
    }

    // The shipped defaults must exceed the longest single measured run by a wide
    // margin, so a token handed to a load-generator child is never near expiry
    // when that child makes its last request.
    assert.ok(IDENTITY_TOKEN_TTL_SECONDS >= 3_600);
    assert.ok(
      IDENTITY_REFRESH_SKEW_SECONDS * 1_000 > CONTENTION_WORKLOAD.durationMs * 2,
      "the refresh margin must comfortably cover one measured run plus its drain",
    );
    assert.ok(IDENTITY_REFRESH_SKEW_SECONDS < IDENTITY_TOKEN_TTL_SECONDS);
    assert.equal(tokenFingerprint(""), null);
    assert.equal(tokenFingerprint(null), null);
  } finally {
    rmSync(identityTemp, { recursive: true, force: true });
  }

  // The runner must read credentials through the accessor rather than caching a
  // string, or the fixture's re-minting is defeated at the call site.
  for (const required of [
    "identity.tokens[identityName]",
    "identity.credentialState(",
    "identity.refresh(",
    "warmupDiagnostic(",
  ]) {
    assert.ok(
      runnerSource.includes(required),
      `demo/local-contention.ts and its libraries must use ${required} so a long sweep cannot outlive its credential`,
    );
  }
  // A diagnostic may name a credential; it may never carry one. The first
  // pattern allows any indentation, since the request now sits in a library.
  for (const forbidden of [/Bearer \$\{bearer\}`,\s+token/, /token: bearer/, /bearerToken:/]) {
    assert.equal(
      forbidden.test(runnerSource),
      false,
      "warm-up diagnostics must never serialize a bearer token",
    );
  }

  // ---------------------------------------------------------------------------
  // Publication registration and evidence serialization
  // ---------------------------------------------------------------------------

  assert.ok(
    isReviewedEvidence(`results/${LOCAL_CONTENTION_SWEEP_NAME}.json`),
    "the published summary path must be registered as reviewed evidence",
  );
  assert.ok(
    isReviewedEvidence(`results/${LOCAL_CONTENTION_SWEEP_NAME}/seed-1.json`),
    "the published per-seed directory must be registered as reviewed evidence",
  );
  assert.ok(REVIEWED_EVIDENCE.includes(`results/${LOCAL_CONTENTION_SWEEP_NAME}.json`));
  // The compatibility corpus must stay a separate, differently named artifact:
  // this release adds evidence, it does not restate the old result.
  assert.ok(REVIEWED_EVIDENCE.includes("results/local-inference-compatibility.json"));
  assert.notEqual(LOCAL_CONTENTION_SWEEP_NAME, "local-inference-compatibility");

  const temp = mkdtempSync(path.join(os.tmpdir(), "moflux-local-contention-verify-"));
  try {
    const runDir = path.join(temp, "runs", LOCAL_CONTENTION_SWEEP_NAME, "20260904T000000Z");
    mkdirSync(runDir, { recursive: true });
    const summary = {
      schemaVersion: 1,
      benchmark: LOCAL_CONTENTION_SWEEP_NAME,
      localContentionProof: passingProof,
      passed: passingProof.passed,
      evidenceLimits: EVIDENCE_LIMITS,
      runs: [],
    };
    writeFileSync(path.join(runDir, "summary.json"), JSON.stringify(summary, null, 2));
    writeFileSync(path.join(runDir, "trace-seed-1.json"), JSON.stringify(traceA, null, 2));
    writeFileSync(path.join(runDir, "comparison-seed-1.json"), JSON.stringify({ seed: 1 }, null, 2));

    const report = publishRun({
      root: temp,
      resultsRoot: temp,
      runDir,
      name: LOCAL_CONTENTION_SWEEP_NAME,
    });
    assert.equal(report.files, 2, "per-seed evidence must be promoted alongside the summary");
    const published = JSON.parse(
      readFileSync(path.join(temp, `${LOCAL_CONTENTION_SWEEP_NAME}.json`), "utf8"),
    );
    assert.equal(published.passed, true);
    assert.equal(published.localContentionProof.passed, true);
    assert.ok(published.publishedFrom.includes(LOCAL_CONTENTION_SWEEP_NAME));
    assert.ok(published.evidenceLimits.gpuPreemption.startsWith("not-claimed"));
    // Reviewed evidence is never replaced by accident.
    assert.throws(
      () => publishRun({ root: temp, resultsRoot: temp, runDir, name: LOCAL_CONTENTION_SWEEP_NAME }),
      /already exists/,
    );
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }

  // ---------------------------------------------------------------------------
  // CLI argument validation
  // ---------------------------------------------------------------------------

  async function runCli(argv: readonly string[]) {
    const child = spawn(process.execPath, [path.join(ROOT, "demo", "local-contention.ts"), ...argv], {
      cwd: ROOT,
      env: { ...process.env, MOFLUX_BENCH_RESULTS_DIR: path.join(os.tmpdir(), "moflux-contention-cli") },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    const code = await new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
    return { code, stdout, stderr };
  }

  const dry = await runCli(["--dry-run", "--seeds=1-5"]);
  assert.equal(dry.code, 0, `${dry.stdout}\n${dry.stderr}`);
  assert.match(dry.stdout, /no inference request was sent/);
  assert.match(dry.stdout, /direct -> static -> moflux/);

  for (const [argv, pattern] of [
    [["--dry-run", "--seeds="], /--seeds must contain/],
    [["--dry-run", "--seeds=5-1"], /invalid seed range/],
    [["--dry-run", "--seeds=-3"], /--seeds must contain/],
    [["--dry-run", "--arms=direct"], /at least two arms/],
    [["--dry-run", "--arms=direct,gpu"], /unknown local-contention arm/],
    [["--dry-run", "--duration-ms=1000"], /--duration-ms must be an integer of at least 30000/],
    [["--dry-run", "--warmup-requests-per-class=0"], /--warmup-requests-per-class/],
  ] as const) {
    const result = await runCli(argv);
    assert.notEqual(result.code, 0, `${argv.join(" ")} must be rejected`);
    assert.match(result.stderr + result.stdout, pattern, `${argv.join(" ")} must explain why`);
  }

  rmSync(path.join(os.tmpdir(), "moflux-contention-cli"), { recursive: true, force: true });
}
