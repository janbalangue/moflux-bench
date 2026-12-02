import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import {
  REVIEWED_EVIDENCE,
  RUNS_DIRNAME,
  assertSafeOutputFile,
  assertSafeResultsDir,
  assertSafeRunDir,
  isReviewedEvidence,
  latestPointerFile,
  publishedTopLevelSummaries,
  repoRelative,
  reviewedEvidenceInside,
  runDir,
  runId,
  sweepRunsDir,
} from "../demo/evidence-paths-lib.ts";

const root = path.join(tmpdir(), "moflux-test-repo");
const at = (rel: string) => path.join(root, ...rel.split("/").filter(Boolean));

describe("REVIEWED_EVIDENCE", () => {
  test("lists each reviewed artifact once, as a file or a directory under results/", () => {
    assert.equal(REVIEWED_EVIDENCE.length, 38);
    assert.ok(Object.isFrozen(REVIEWED_EVIDENCE));
    assert.equal(new Set(REVIEWED_EVIDENCE).size, REVIEWED_EVIDENCE.length);
    for (const entry of REVIEWED_EVIDENCE) assert.match(entry, /^results\/[a-z0-9.-]+(\/|\.json)$/);
    assert.deepEqual(REVIEWED_EVIDENCE.slice(0, 4), ["results/published/", "results/curated/", "results/tenant-fairness.json", "results/tenant-fairness/"]);
    assert.equal(RUNS_DIRNAME, "runs");
  });
});

describe("repoRelative", () => {
  test("gives a path from the root with forward slashes", () => {
    assert.equal(repoRelative(at("results/x.json"), root), "results/x.json");
    assert.equal(repoRelative(root, root), "");
    assert.equal(repoRelative(path.join(tmpdir(), "elsewhere"), root), "../elsewhere");
  });
});

describe("isReviewedEvidence", () => {
  test("a reviewed file, a reviewed directory and everything under it", () => {
    for (const rel of [
      "results/published", "results/published/", "results/published/x/y.json", "results/curated/README.md",
      "results/tenant-fairness.json", "results/tenant-fairness", "results/tenant-fairness/seed-1.json",
    ]) {
      assert.equal(isReviewedEvidence(rel), true, rel);
    }
  });

  test("generated output, the results root and look-alike names are not reviewed", () => {
    for (const rel of [
      "results/tenant-fairness.json.bak", "results", "results/", "results/runs/sweep/1", "results/lending.json", "", ".",
      "results/publishedx", "other/results/published",
    ]) {
      assert.equal(isReviewedEvidence(rel), false, rel);
    }
  });
});

describe("publishedTopLevelSummaries", () => {
  test("keeps the reviewed summaries and drops what a run leaves beside them", () => {
    const found = [
      "CATALOG.md", "baseline.json", "coordinator-ladder.json", "curated", "runs", "scenario-trace.json",
      "tenant-fairness", "tenant-fairness.json", "video-seed-sweep.json", "vllm-contention.json",
    ];
    assert.deepEqual(publishedTopLevelSummaries(found), ["tenant-fairness.json", "video-seed-sweep.json", "vllm-contention.json"]);
    assert.deepEqual(publishedTopLevelSummaries([]), []);
  });
});

describe("reviewedEvidenceInside", () => {
  test("the root contains all of it, as a copy", () => {
    for (const rel of ["", ".", "results", "results/"]) assert.deepEqual(reviewedEvidenceInside(rel), [...REVIEWED_EVIDENCE]);
    assert.notEqual(reviewedEvidenceInside(""), REVIEWED_EVIDENCE);
  });

  test("a reviewed directory or a run directory contains none", () => {
    for (const rel of ["results/curated", "results/vllm-metal-long-context", "results/runs", "res"]) assert.deepEqual(reviewedEvidenceInside(rel), []);
  });
});

describe("assertSafeResultsDir", () => {
  test("allows the results root and anything that is not reviewed", () => {
    assert.equal(assertSafeResultsDir(at("results"), root), at("results"));
    assert.equal(assertSafeResultsDir(at("results/runs/x"), root), at("results/runs/x"));
  });

  test("refuses reviewed evidence, naming what it was asked to be", () => {
    const refusal = (rel: string, label = "results directory") => ({
      message: `refusing to use reviewed evidence as a ${label}: ${rel}\n` +
        "Reviewed evidence is only changed by demo/publish-evidence.ts. Point MOFLUX_BENCH_RESULTS_DIR somewhere else.",
    });
    for (const rel of ["results/curated", "results/tenant-fairness.json", "results/published/deep"]) {
      assert.throws(() => assertSafeResultsDir(at(rel), root), refusal(rel));
    }
    assert.throws(() => assertSafeResultsDir(at("results/curated"), root, "sweep directory"), refusal("results/curated", "sweep directory"));
  });
});

describe("assertSafeRunDir", () => {
  test("allows a directory that neither is nor contains reviewed evidence", () => {
    assert.equal(assertSafeRunDir(at("results/runs/x/1"), root), at("results/runs/x/1"));
    assert.equal(assertSafeRunDir(at("scratch"), root), at("scratch"));
  });

  test("refuses to clear a directory that contains reviewed evidence", () => {
    const destroyed = `would destroy: ${REVIEWED_EVIDENCE.join(", ")}`;
    assert.throws(() => assertSafeRunDir(at("results"), root), {
      message: `refusing to clear a run directory that contains reviewed evidence: results\n${destroyed}`,
    });
    assert.throws(() => assertSafeRunDir(root, root), {
      message: `refusing to clear a run directory that contains reviewed evidence: \n${destroyed}`,
    });
    assert.throws(() => assertSafeRunDir(at("results"), root, "seed directory"), {
      message: `refusing to clear a seed directory that contains reviewed evidence: results\n${destroyed}`,
    });
  });

  test("refuses reviewed evidence itself", () => {
    for (const rel of ["results/curated", "results/vllm-contention"]) {
      assert.throws(() => assertSafeRunDir(at(rel), root), {
        message: `refusing to use reviewed evidence as a run directory: ${rel}\n` +
          "Reviewed evidence is only changed by demo/publish-evidence.ts. Point MOFLUX_BENCH_RESULTS_DIR somewhere else.",
      });
    }
  });
});

describe("assertSafeOutputFile", () => {
  test("allows a run's own files and generated summaries", () => {
    assert.equal(assertSafeOutputFile(at("results/runs/x/1/summary.json"), root), at("results/runs/x/1/summary.json"));
    assert.equal(assertSafeOutputFile(at("results/lending.json"), root), at("results/lending.json"));
  });

  test("refuses to write reviewed evidence", () => {
    const refusal = (rel: string, label = "output file") => ({
      message: `refusing to write reviewed evidence as a ${label}: ${rel}\nUse demo/publish-evidence.ts to promote a completed run instead.`,
    });
    for (const rel of ["results/tenant-fairness.json", "results/curated/a.json"]) {
      assert.throws(() => assertSafeOutputFile(at(rel), root), refusal(rel));
    }
    assert.throws(() => assertSafeOutputFile(at("results/curated/a.json"), root, "summary"), refusal("results/curated/a.json", "summary"));
  });
});

describe("run directories", () => {
  test("a run id is a sortable UTC timestamp with an optional suffix", () => {
    assert.equal(runId(new Date("2026-08-01T22:36:25.123Z")), "20260801T223625Z");
    assert.equal(runId(new Date("2026-08-01T22:36:25.000Z"), "b"), "20260801T223625Z-b");
    assert.equal(runId(new Date(0), ""), "19700101T000000Z");
    assert.match(runId(), /^\d{8}T\d{6}Z$/);
  });

  test("every run of a sweep lives under results/runs/<sweep>", () => {
    assert.equal(sweepRunsDir(at("results"), "sweep"), at("results/runs/sweep"));
    assert.equal(runDir(at("results"), "sweep", "id"), at("results/runs/sweep/id"));
    assert.equal(latestPointerFile(at("results"), "sweep"), at("results/runs/sweep/latest.json"));
  });
});
