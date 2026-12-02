import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import {
  assertDockerAvailable,
  composeCommand,
  discoverLocalSource,
  ensureRuntimeImage,
  parseEnvFile,
} from "../demo/runtime-image-lib.ts";

const temp = mkdtempSync(path.join(tmpdir(), "moflux-test-runtime-image-"));
after(() => rmSync(temp, { recursive: true, force: true }));

/** Creates a directory that looks like a runtime's source at some version. */
function sourceDir(name: string, packageJson: string): string {
  const dir = path.join(temp, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "Dockerfile"), "FROM scratch\n");
  writeFileSync(path.join(dir, "package.json"), packageJson);
  return dir;
}

const root = path.join(temp, "parent", "bench");
mkdirSync(root, { recursive: true });
const beside = sourceDir(path.join("parent", "tyr"), JSON.stringify({ version: "1.2.3" }));
const elsewhere = sourceDir("elsewhere", JSON.stringify({ version: "9.9.9" }));
const SOURCE_KEY = "MOFLUX_TEST_SOURCE_DIR";

describe("parseEnvFile", () => {
  test("reads assignments, trims them, and strips one pair of matching quotes", () => {
    const file = path.join(temp, "sample.env");
    writeFileSync(file, '# comment\nA=1\n B = two words \nC="quoted value"\nD=\'single\'\n=novalue\nNOEQUALS\n\nE=\nF=a=b\r\nG="unterminated\nA=override\n');
    assert.deepEqual(parseEnvFile(file), { A: "override", B: "two words", C: "quoted value", D: "single", E: "", F: "a=b", G: '"unterminated' });
  });

  test("a missing file is an empty environment", () => {
    assert.deepEqual(parseEnvFile(path.join(temp, "missing.env")), {});
  });
});

describe("discoverLocalSource", () => {
  const query = { root, envKey: SOURCE_KEY, repoName: "tyr", version: "1.2.3" };
  after(() => { delete process.env[SOURCE_KEY]; });

  test("finds the repository beside this one when its version matches", () => {
    assert.equal(discoverLocalSource(query), beside);
    assert.equal(discoverLocalSource({ ...query, version: "9.9.9" }), undefined);
    assert.equal(discoverLocalSource({ ...query, repoName: "absent" }), undefined);
  });

  test("tries a named directory first, relative to the root or absolute", () => {
    assert.equal(discoverLocalSource({ ...query, repoName: "absent", sourceDir: elsewhere, version: "9.9.9" }), elsewhere);
    assert.equal(discoverLocalSource({ ...query, repoName: "absent", sourceDir: "../tyr" }), beside);
    assert.equal(discoverLocalSource({ ...query, repoName: "absent", sourceDir: path.join(temp, "no-such-dir") }), undefined);
    // A named directory at the wrong version falls through to the one beside.
    assert.equal(discoverLocalSource({ ...query, sourceDir: elsewhere }), beside);
  });

  test("reads the directory from the environment unless one is passed", () => {
    process.env[SOURCE_KEY] = elsewhere;
    assert.equal(discoverLocalSource({ ...query, repoName: "absent", version: "9.9.9" }), elsewhere);
    assert.equal(discoverLocalSource({ ...query, repoName: "absent", version: "9.9.9", sourceDir: beside }), undefined);
    delete process.env[SOURCE_KEY];
    assert.equal(discoverLocalSource({ ...query, repoName: "absent", version: "9.9.9" }), undefined);
  });

  test("a package file that cannot be read has no version", () => {
    for (const [name, body] of [["nulljson", "null"], ["badjson", "{"], ["stringjson", '"text"'], ["noversion", "{}"]]) {
      assert.equal(discoverLocalSource({ ...query, repoName: "absent", sourceDir: sourceDir(name, body) }), undefined);
    }
  });
});

// The docker helpers run against a stand-in `docker` that records its
// arguments and exits as the scenario says, so no Docker is needed.
describe("docker helpers", { skip: process.platform === "win32" }, () => {
  const bin = path.join(temp, "bin");
  const log = path.join(temp, "docker.log");
  const saved = { PATH: process.env.PATH, DOCKER_LOG: process.env.DOCKER_LOG, DOCKER_SCENARIO: process.env.DOCKER_SCENARIO };

  before(() => {
    mkdirSync(bin);
    writeFileSync(path.join(bin, "docker"), [
      "#!/bin/sh",
      'echo "$@" >> "$DOCKER_LOG"',
      'case "$DOCKER_SCENARIO:$1" in',
      '  down:info) echo "daemon down" >&2; exit 1;;',
      "  *:info) exit 0;;",
      "  present:image) exit 0;;",
      '  built:image) [ "$(grep -c "^image inspect" "$DOCKER_LOG")" -ge 2 ] && exit 0; exit 1;;',
      "  *:image) exit 1;;",
      "  *:build) exit 0;;",
      '  composefail:compose) echo "out text"; echo "err text" >&2; exit 3;;',
      "  quiet:compose) exit 0;;",
      '  *:compose) echo "compose ok"; exit 0;;',
      "esac",
      "exit 0",
      "",
    ].join("\n"));
    chmodSync(path.join(bin, "docker"), 0o755);
    process.env.PATH = `${bin}${path.delimiter}${saved.PATH ?? ""}`;
    process.env.DOCKER_LOG = log;
  });
  after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  /** Starts a scenario with an empty call log. */
  const scenario = (name: string) => { process.env.DOCKER_SCENARIO = name; writeFileSync(log, ""); };
  const calls = () => readFileSync(log, "utf8").split("\n").filter(Boolean);
  const image = { root, image: "tyr:1.2.3", envKey: SOURCE_KEY, repoName: "tyr", version: "1.2.3", label: "Tyr" };
  const compose = { project: "p", envFile: "e.env", composeFile: "c.yaml", args: ["ps", "-q"] };

  test("assertDockerAvailable passes when the daemon answers", () => {
    scenario("present");
    assertDockerAvailable();
    assert.deepEqual(calls(), ["info"]);
  });

  test("assertDockerAvailable names a daemon that is down", () => {
    scenario("down");
    assert.throws(() => assertDockerAvailable(), { message: "Docker is required for this demo and the Docker daemon is not available." });
  });

  test("assertDockerAvailable names a missing docker command, with its cause", () => {
    const withDocker = process.env.PATH;
    process.env.PATH = path.join(temp, "empty-path");
    try {
      assert.throws(() => assertDockerAvailable(), (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.equal(error.message, "Docker is required for this demo; the docker command is missing or unavailable.");
        assert.ok(error.cause instanceof Error);
        return true;
      });
    } finally {
      process.env.PATH = withDocker;
    }
  });

  test("ensureRuntimeImage does nothing when the image is there", (t) => {
    scenario("present");
    const printed = t.mock.method(console, "log", () => {});
    ensureRuntimeImage(image);
    assert.deepEqual(calls(), ["image inspect tyr:1.2.3"]);
    assert.equal(printed.mock.callCount(), 0);
  });

  test("ensureRuntimeImage builds a missing image from local source", (t) => {
    scenario("built");
    const printed = t.mock.method(console, "log", () => {});
    ensureRuntimeImage(image);
    assert.deepEqual(calls(), ["image inspect tyr:1.2.3", `build -t tyr:1.2.3 ${beside}`, "image inspect tyr:1.2.3"]);
    assert.deepEqual(printed.mock.calls.map((call) => call.arguments), [[`Building Tyr 1.2.3 from ${beside}`]]);
  });

  test("ensureRuntimeImage fails when the build leaves no image", (t) => {
    scenario("absent");
    t.mock.method(console, "log", () => {});
    assert.throws(() => ensureRuntimeImage(image), { message: "Docker build completed but tyr:1.2.3 is still unavailable" });
    assert.deepEqual(calls(), ["image inspect tyr:1.2.3", `build -t tyr:1.2.3 ${beside}`, "image inspect tyr:1.2.3"]);
  });

  test("ensureRuntimeImage says where to put the source when it finds none", () => {
    scenario("absent");
    assert.throws(() => ensureRuntimeImage({ ...image, repoName: "absent" }), {
      message: `Tyr image tyr:1.2.3 is unavailable. Build/pull it first, place absent 1.2.3 beside moflux-bench, or set ${SOURCE_KEY} to that source directory.`,
    });
    assert.deepEqual(calls(), ["image inspect tyr:1.2.3"]);
  });

  test("ensureRuntimeImage refuses an image that is not configured", () => {
    scenario("present");
    assert.throws(() => ensureRuntimeImage({ ...image, image: undefined }), { message: "Tyr image is not configured" });
    assert.throws(() => ensureRuntimeImage({ ...image, image: "" }), { message: "Tyr image is not configured" });
    assert.deepEqual(calls(), []);
  });

  test("composeCommand runs the project's compose file and captures its output", () => {
    scenario("present");
    const result = composeCommand(compose);
    assert.deepEqual([result.status, result.stdout, result.stderr], [0, "compose ok\n", ""]);
    assert.deepEqual(calls(), ["compose -p p --env-file e.env -f c.yaml ps -q"]);
  });

  test("composeCommand throws on failure with what the command wrote", () => {
    scenario("composefail");
    assert.throws(() => composeCommand(compose), { message: "docker compose -p p --env-file e.env -f c.yaml ps -q failed: err text\n\nout text" });
  });

  test("composeCommand can return a failure instead", () => {
    scenario("composefail");
    const result = composeCommand({ ...compose, allowFailure: true, cwd: temp });
    assert.deepEqual([result.status, result.stdout, result.stderr], [3, "out text\n", "err text\n"]);
  });

  test("composeCommand captures nothing when it shares this process's output", () => {
    scenario("quiet");
    const result = composeCommand({ ...compose, inherit: true, env: { ...process.env } });
    assert.deepEqual([result.status, result.stdout, result.stderr], [0, null, null]);
  });
});
