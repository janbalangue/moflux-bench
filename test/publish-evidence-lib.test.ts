import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, describe, test } from "node:test";
import { evidenceFiles, publishRun, retargetSummary } from "../demo/publish-evidence-lib.ts";
import type { SweepSummary } from "../demo/publish-evidence-lib.ts";

const temp = mkdtempSync(path.join(tmpdir(), "moflux-test-publish-"));
after(() => rmSync(temp, { recursive: true, force: true }));

const RUN = "results/runs/video-seed-sweep/20261002T000000Z";
const NOW = new Date("2026-10-02T03:04:05.678Z");
const EVIDENCE = ["backend-events.JSONL", "baseline-seed-1.json", "seed-1/deep/er/config.yml", "seed-1/summary.json", "seed-1/tyr-overload.yaml", "trace-seed-1.json"];

function write(dir: string, rel: string, text: string): void {
  const file = path.join(dir, rel);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
}
const sha = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");
const readJson = (file: string): unknown => JSON.parse(readFileSync(file, "utf8"));

/** Every file under a directory, as paths relative to it. */
function tree(dir: string, base = dir): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? tree(full, base) : [path.relative(base, full)];
  }).sort();
}

let repos = 0;
/** A repository with one completed run: evidence at the top and nested, and files that are not evidence. */
function makeRepo(summary?: object): { repo: string; results: string; runDir: string } {
  const repo = path.join(temp, `repo-${++repos}`);
  const runDir = path.join(repo, RUN);
  write(runDir, "summary.json", JSON.stringify(summary ?? {
    sweep: "video-seed-sweep",
    outputs: { summary: `${RUN}/summary.json`, seedRunsDirectory: RUN, note: "kept" },
    runs: [{ seed: 1, arms: { baseline: `${RUN}/baseline-seed-1.json`, trace: `${RUN}/trace-seed-1.json` }, scenario: { trace: { hash: "h" } } }],
  }, null, 2));
  write(runDir, "baseline-seed-1.json", '{"seed":1}\n');
  write(runDir, "trace-seed-1.json", '{"entries":[]}');
  write(runDir, "seed-1/summary.json", '{"nested":true}');
  write(runDir, "seed-1/tyr-overload.yaml", "a: 1\n");
  write(runDir, "seed-1/deep/er/config.yml", "b: 2\n");
  write(runDir, "backend-events.JSONL", '{"event":"scheduled"}\n');
  write(runDir, "process.log", "not evidence\n");
  write(runDir, "notes.txt", "not evidence\n");
  write(runDir, "data.json.bak", "not evidence\n");
  mkdirSync(path.join(runDir, "empty"), { recursive: true });
  symlinkSync(path.join(runDir, "trace-seed-1.json"), path.join(runDir, "linked.json"));
  return { repo, results: path.join(repo, "results"), runDir };
}
const alreadyThere = (summary: string, directory: string) => ({
  message: `${summary} already exists.\n` +
    "Publishing would replace evidence that may already be cited elsewhere.\n" +
    "Check what would change first:\n" +
    `  git diff --stat -- ${summary} ${directory}\n` +
    "Then re-run with --force if replacing it is intended.",
});

describe("retargetSummary", () => {
  const FROM = "results/runs/video/r1";
  const summary: SweepSummary = {
    sweep: "video",
    outputs: { summary: `${FROM}/summary.json` },
    runs: [
      { seed: 1, arms: { baseline: `${FROM}/baseline-seed-1.json`, moflux: `${FROM}/seed-1/summary.json`, trace: `${FROM}/trace-seed-1.json`, count: 5, none: null, nested: { a: 1 } },
        scenario: { name: "s", trace: { hash: "abc", file: "/tmp/scratch.json" } } },
      { seed: 2, arms: { baseline: `${FROM}/baseline-seed-2.json` }, scenario: { name: "no-trace" } },
      { seed: 3, arms: { baseline: `${FROM}/b.json` }, scenario: { trace: { hash: "x" } } },
      { seed: 4, arms: { trace: `${FROM}/t.json` }, scenario: null },
      { seed: 5 },
      { seed: 6, arms: null, scenario: { trace: null } },
    ],
  };
  const retargeted = {
    sweep: "video",
    outputs: { summary: `${FROM}/summary.json` },
    runs: [
      { seed: 1, arms: { baseline: "results/video/baseline-seed-1.json", moflux: "results/video/seed-1/summary.json", trace: "results/video/trace-seed-1.json", count: 5, none: null, nested: { a: 1 } },
        scenario: { name: "s", trace: { hash: "abc", file: "/tmp/scratch.json", evidence: "results/video/trace-seed-1.json" } } },
      { seed: 2, arms: { baseline: "results/video/baseline-seed-2.json" }, scenario: { name: "no-trace" } },
      { seed: 3, arms: { baseline: "results/video/b.json" }, scenario: { trace: { hash: "x" } } },
      { seed: 4, arms: { trace: "results/video/t.json" }, scenario: null },
      { seed: 5, scenario: undefined, arms: {} },
      { seed: 6, arms: {}, scenario: { trace: null } },
    ],
  };

  test("moves every arm's pointer and names the published trace as the scenario's evidence", () => {
    const before = JSON.stringify(summary);
    assert.deepEqual(retargetSummary(summary, FROM, "results/video"), retargeted);
    assert.deepEqual(retargetSummary(summary, `${FROM}/`, "results/video/"), retargeted);
    assert.equal(JSON.stringify(summary), before, "the summary passed in is left as it was");
  });

  test("leaves the summary's other fields alone, the outputs included", () => {
    const result = retargetSummary(summary, FROM, "results/video");
    assert.equal(result.outputs, summary.outputs);
    assert.equal(result.sweep, "video");
  });

  test("a summary without runs gets an empty list", () => {
    assert.deepEqual(retargetSummary({ name: "none" }, "a", "b"), { name: "none", runs: [] });
    assert.deepEqual(retargetSummary({ runs: null, x: 1 }, "a", "b"), { runs: [], x: 1 });
    assert.deepEqual(retargetSummary({}, "", ""), { runs: [] });
  });

  test("a trace gets no evidence pointer when the run has no trace arm", () => {
    assert.deepEqual(retargetSummary({ runs: [{ arms: { a: "a/x.json" }, scenario: { trace: {} } }] }, "a", "b"),
      { runs: [{ arms: { a: "b/x.json" }, scenario: { trace: {} } }] });
  });

  test("refuses a pointer that is not inside the run directory", () => {
    assert.throws(() => retargetSummary(summary, "results/runs/video/r2", "results/video"),
      { message: `runs[0].arms.baseline does not point into results/runs/video/r2/: ${FROM}/baseline-seed-1.json` });
    assert.throws(() => retargetSummary(summary, "results/runs/video/r", "results/video"),
      { message: `runs[0].arms.baseline does not point into results/runs/video/r/: ${FROM}/baseline-seed-1.json` }, "a shared name prefix is not the directory");
    assert.throws(() => retargetSummary({ runs: [{ arms: { ok: "a/1.json" } }, { arms: { trace: "other/x.json" } }] }, "a", "b"),
      { message: "runs[1].arms.trace does not point into a/: other/x.json" });
  });
});

describe("evidenceFiles", () => {
  const { runDir } = makeRepo();

  test("lists JSON, JSONL and YAML files at any depth, sorted, without the run's own summary", () => {
    assert.deepEqual(evidenceFiles(runDir), EVIDENCE);
  });

  test("keeps a nested summary.json, and starts from a subdirectory when given one", () => {
    assert.deepEqual(evidenceFiles(runDir, "seed-1"), ["seed-1/deep/er/config.yml", "seed-1/summary.json", "seed-1/tyr-overload.yaml"]);
  });

  test("an empty directory has none, and a missing one is an error", () => {
    assert.deepEqual(evidenceFiles(path.join(runDir, "empty")), []);
    assert.throws(() => evidenceFiles(path.join(runDir, "missing")), { code: "ENOENT" });
  });
});

describe("publishRun", () => {
  test("promotes a run to results/<name>.json and results/<name>/ with its pointers moved", () => {
    const { repo, results, runDir } = makeRepo();
    const report = publishRun({ root: repo, resultsRoot: results, runDir, name: "video-seed-sweep", now: NOW });
    assert.deepEqual(report, { name: "video-seed-sweep", reviewed: true, replaced: false, summary: "results/video-seed-sweep.json",
      directory: "results/video-seed-sweep", files: 6, from: RUN });
    assert.deepEqual(tree(path.join(results, "video-seed-sweep")), EVIDENCE);
    for (const file of EVIDENCE) assert.equal(sha(path.join(results, "video-seed-sweep", file)), sha(path.join(runDir, file)), file);
    const published = path.join(results, "video-seed-sweep.json");
    assert.deepEqual(readJson(published), {
      sweep: "video-seed-sweep",
      outputs: { summary: "results/video-seed-sweep.json", seedRunsDirectory: "results/video-seed-sweep", note: "kept" },
      runs: [{ seed: 1, arms: { baseline: "results/video-seed-sweep/baseline-seed-1.json", trace: "results/video-seed-sweep/trace-seed-1.json" },
        scenario: { trace: { hash: "h", evidence: "results/video-seed-sweep/trace-seed-1.json" } } }],
      publishedAt: "2026-10-02T03:04:05.678Z",
      publishedFrom: RUN,
    });
    assert.equal(readFileSync(published, "utf8").endsWith("}"), true, "a published summary has no trailing newline");
    assert.equal(readFileSync(published, "utf8").includes('\n  "sweep"'), true, "and is indented by two spaces");
  });

  test("says when the target is not one of the reviewed paths", () => {
    const { repo, results, runDir } = makeRepo();
    const report = publishRun({ root: repo, resultsRoot: results, runDir, name: "scratch.v1_2-x", now: NOW });
    assert.deepEqual(report, { name: "scratch.v1_2-x", reviewed: false, replaced: false, summary: "results/scratch.v1_2-x.json",
      directory: "results/scratch.v1_2-x", files: 6, from: RUN });
  });

  test("refuses to replace evidence unless forced, and a forced publish clears what was there", () => {
    const { repo, results, runDir } = makeRepo();
    const options = { root: repo, resultsRoot: results, runDir, name: "video-seed-sweep", now: NOW };
    publishRun(options);
    writeFileSync(path.join(results, "video-seed-sweep", "stale.json"), "{}");
    assert.throws(() => publishRun(options), alreadyThere("results/video-seed-sweep.json", "results/video-seed-sweep"));
    assert.equal(existsSync(path.join(results, "video-seed-sweep", "stale.json")), true, "a refusal changes nothing");
    const forced = publishRun({ ...options, force: true, layout: "legacy" });
    assert.deepEqual([forced.replaced, forced.files], [true, 6]);
    assert.deepEqual(tree(path.join(results, "video-seed-sweep")), EVIDENCE);
  });

  test("a leftover directory alone also counts as existing evidence", () => {
    const { repo, results, runDir } = makeRepo();
    mkdirSync(path.join(results, "video-seed-sweep"), { recursive: true });
    assert.throws(() => publishRun({ root: repo, resultsRoot: results, runDir, name: "video-seed-sweep" }),
      alreadyThere("results/video-seed-sweep.json", "results/video-seed-sweep"));
  });

  test("the run layout keeps everything under one directory with the source summary and a hash of every file", () => {
    const { repo, results, runDir } = makeRepo();
    const nestedRoot = path.join(results, "published", "fixture", "control");
    const target = path.join(nestedRoot, "20261002T000000Z");
    const directory = "results/published/fixture/control/20261002T000000Z";
    const options = { root: repo, resultsRoot: nestedRoot, runDir, name: "20261002T000000Z", layout: "run", now: NOW };
    assert.deepEqual(publishRun(options), { name: "20261002T000000Z", reviewed: true, replaced: false, summary: `${directory}/summary.json`,
      directory, files: 6, from: RUN });
    assert.deepEqual(tree(target), ["original-summary.json", "provenance.json", ...EVIDENCE.map((file) => `raw/${file}`), "summary.json"].sort());
    assert.equal(readFileSync(path.join(target, "original-summary.json"), "utf8"), readFileSync(path.join(runDir, "summary.json"), "utf8"));
    assert.deepEqual(readJson(path.join(target, "summary.json")), {
      sweep: "video-seed-sweep",
      outputs: { summary: `${directory}/summary.json`, seedRunsDirectory: `${directory}/raw`, note: "kept" },
      runs: [{ seed: 1, arms: { baseline: `${directory}/raw/baseline-seed-1.json`, trace: `${directory}/raw/trace-seed-1.json` },
        scenario: { trace: { hash: "h", evidence: `${directory}/raw/trace-seed-1.json` } } }],
      publishedAt: "2026-10-02T03:04:05.678Z",
      publishedFrom: RUN,
    });
    assert.deepEqual(readJson(path.join(target, "provenance.json")), {
      sourceRun: RUN,
      publishedAt: "2026-10-02T03:04:05.678Z",
      originalRuntime: null,
      sha256: Object.fromEntries(["summary.json", ...EVIDENCE].map((file) => [file, sha(path.join(runDir, file))])),
      layout: "run",
      rawDirectory: "raw",
      note: "Source summary preserved as original-summary.json; JSON, YAML and scheduler JSONL bytes preserved under raw/. Text process logs omitted.",
    });
    assert.equal(readFileSync(path.join(target, "provenance.json"), "utf8").endsWith("}\n"), true);
    assert.throws(() => publishRun(options), alreadyThere(`${directory}/summary.json`, directory));
    assert.equal(publishRun({ ...options, force: true }).replaced, true);
  });

  test("a summary without runs or with outputs that are not a record is published as it is", () => {
    const { repo, results, runDir } = makeRepo({ runtime: { node: "v24" }, outputs: "not an object", note: "no runs" });
    const nestedRoot = path.join(results, "published", "fixture", "control");
    publishRun({ root: repo, resultsRoot: nestedRoot, runDir, name: "odd", layout: "run", now: NOW });
    assert.deepEqual(readJson(path.join(nestedRoot, "odd", "summary.json")), { runtime: { node: "v24" }, outputs: "not an object", note: "no runs",
      runs: [], publishedAt: "2026-10-02T03:04:05.678Z", publishedFrom: RUN });
    assert.deepEqual(readJson(path.join(nestedRoot, "odd", "provenance.json")), {
      sourceRun: RUN,
      publishedAt: "2026-10-02T03:04:05.678Z",
      originalRuntime: { node: "v24" },
      sha256: Object.fromEntries(["summary.json", ...EVIDENCE].map((file) => [file, sha(path.join(runDir, file))])),
      layout: "run",
      rawDirectory: "raw",
      note: "Source summary preserved as original-summary.json; JSON, YAML and scheduler JSONL bytes preserved under raw/. Text process logs omitted.",
    });
  });

  test("records the current time unless given one", () => {
    const { repo, results, runDir } = makeRepo();
    const started = Date.now();
    publishRun({ root: repo, resultsRoot: results, runDir, name: "clocked" });
    const published = readJson(path.join(results, "clocked.json"));
    assert.ok(typeof published === "object" && published !== null && "publishedAt" in published && typeof published.publishedAt === "string");
    assert.ok(Date.parse(published.publishedAt) >= started && Date.parse(published.publishedAt) <= Date.now());
  });

  test("refuses a name that is not a plain file name, and an unknown layout", () => {
    const { repo, results, runDir } = makeRepo();
    const publish = (name: string, layout?: string) => publishRun({ root: repo, resultsRoot: results, runDir, name, layout });
    assert.throws(() => publish(""), { message: 'invalid evidence name ""' });
    assert.throws(() => publish(".."), { message: 'invalid evidence name ".."' });
    assert.throws(() => publish("a/b"), { message: 'invalid evidence name "a/b"' });
    assert.throws(() => publish(".hidden"), { message: 'invalid evidence name ".hidden"' });
    assert.throws(() => publish("-x"), { message: 'invalid evidence name "-x"' });
    assert.throws(() => publish("ok", "sideways"), { message: 'invalid publication layout "sideways"' });
    assert.deepEqual(tree(results).filter((file) => !file.startsWith("runs")), [], "nothing was published");
  });

  test("refuses a directory that holds no summary", () => {
    const { repo, results, runDir } = makeRepo();
    assert.throws(() => publishRun({ root: repo, resultsRoot: results, runDir: path.join(runDir, "empty"), name: "ok" }),
      { message: `no summary.json in ${RUN}/empty; is that a completed run?` });
  });

  test("a pointer outside the run stops the publish before anything is replaced", () => {
    const { repo, results, runDir } = makeRepo({ outputs: { summary: "x" }, runs: [{ arms: { a: "elsewhere/a.json" } }] });
    mkdirSync(path.join(results, "outside"), { recursive: true });
    writeFileSync(path.join(results, "outside", "kept.json"), "{}");
    assert.throws(() => publishRun({ root: repo, resultsRoot: results, runDir, name: "outside", force: true }),
      { message: `runs[0].arms.a does not point into ${RUN}/: elsewhere/a.json` });
    assert.equal(existsSync(path.join(results, "outside", "kept.json")), true);
    assert.equal(existsSync(path.join(results, "outside.json")), false);
  });
});
