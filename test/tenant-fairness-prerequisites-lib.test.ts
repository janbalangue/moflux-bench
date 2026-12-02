import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";
import { LATCHFLO_VERSION, TYR_VERSION } from "../demo/env-lib.ts";
import { parseEnv, tenantPrerequisites } from "../demo/tenant-fairness-prerequisites-lib.ts";

// Every expected value, message and command here was recorded from the code as it stood in the JavaScript tenant-fairness script at v0.54.0.

const temp = mkdtempSync(path.join(tmpdir(), "moflux-test-tenant-prerequisites-"));
after(() => rmSync(temp, { recursive: true, force: true }));

describe("parseEnv", () => {
  const file = path.join(temp, "sample.env");
  const parsed = (text: string) => { writeFileSync(file, text); return parseEnv(file); };

  test("reads one KEY=value a line, without comments, blank lines and the space around a key or a value", () => {
    assert.deepEqual(parsed("A=1\nB=two words\n# note\n\n  # indented note\n  C = spaced \n"), { A: "1", B: "two words", C: "spaced" });
  });

  test("takes one pair of matching quotes off a value, and leaves quotes that do not match", () => {
    assert.deepEqual(parsed('A="quoted"\nB=\'single\'\nC="mixed\'\nD=""\nE="a=b"\n'), { A: "quoted", B: "single", C: "\"mixed'", D: "", E: "a=b" });
  });

  test("reads Windows line ends, an empty value and a value with an equals sign, and lets a later line win", () => {
    assert.deepEqual(parsed("A=1\r\nB=\r\nC==\r\nA=again\r\n"), { A: "again", B: "", C: "=" });
  });

  test("skips a line without a key", () => {
    assert.deepEqual(parsed("=novalue\nNOEQUALS\n"), {});
    assert.deepEqual(parsed(""), {});
  });

  test("a file that is not there is an error", () => {
    assert.throws(() => parseEnv(path.join(temp, "none.env")), { code: "ENOENT" });
  });
});

// Docker and OpenSSL are stand-ins: scripts first on PATH that log how they were called and exit as the scenario says.
describe("tenantPrerequisites", { skip: process.platform === "win32" }, () => {
  const bin = path.join(temp, "bin");
  const root = path.join(temp, "repo");
  const envFile = path.join(root, "demo", "moflux", ".env");
  const logs = { docker: path.join(temp, "docker.log"), openssl: path.join(temp, "openssl.log") };
  const KEYS = ["PATH", "TF_DOCKER_LOG", "TF_OPENSSL_LOG", "TF_DOCKER_SCENARIO"];
  const saved = KEYS.map((key): [string, string | undefined] => [key, process.env[key]]);
  let withStandIns = "";
  const { command, discoverLocalSource, validateImages, validatePrerequisites } = tenantPrerequisites({ root, envFile });

  before(() => {
    mkdirSync(bin);
    mkdirSync(root);
    writeFileSync(path.join(bin, "docker"), [
      "#!/bin/sh",
      'echo "$@" >> "$TF_DOCKER_LOG"',
      'case "$TF_DOCKER_SCENARIO:$1 $2" in',
      '  no-daemon:"info "*) echo "the daemon is not running" >&2; exit 1;;',
      '  no-image:"image inspect"|no-pull:"image inspect") exit 1;;',
      '  no-pull:"pull "*) echo "pull access denied" >&2; exit 1;;',
      '  on-stdout:*) echo "said on stdout"; exit 2;;',
      "  silent:*) exit 3;;",
      "esac",
      'case "$1" in --version) echo "Docker version 0.0.0, stand-in";; where) pwd -P;; esac',
      "exit 0",
      "",
    ].join("\n"));
    writeFileSync(path.join(bin, "openssl"), ["#!/bin/sh", 'echo "$@" >> "$TF_OPENSSL_LOG"', "exit 0", ""].join("\n"));
    chmodSync(path.join(bin, "docker"), 0o755);
    chmodSync(path.join(bin, "openssl"), 0o755);
    withStandIns = `${bin}${path.delimiter}${process.env.PATH ?? ""}`;
    process.env.TF_DOCKER_LOG = logs.docker;
    process.env.TF_OPENSSL_LOG = logs.openssl;
  });
  after(() => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  /** Every test starts with the stand-ins first on PATH, their logs empty and no source tree beside the root. */
  beforeEach(() => {
    process.env.PATH = withStandIns;
    delete process.env.TF_DOCKER_SCENARIO;
    for (const file of Object.values(logs)) writeFileSync(file, "");
    for (const name of ["tyr-admission-controller", "tyr-admission-controller-next", "tyr-admission-controller-note", "latchflo-control-plane-main", "sources"]) rmSync(path.join(temp, name), { recursive: true, force: true });
    assert.match(command("docker", ["--version"], { quiet: true }).stdout, /stand-in/, "the docker on PATH must be the stand-in");
    writeFileSync(logs.docker, "");
  });

  const calls = (file: string) => readFileSync(file, "utf8").split("\n").filter(Boolean);
  /** A source tree as the runner looks for one: a Dockerfile, and a package.json that says its version. */
  function sourceTree(directory: string, version: string | null, dockerfile = true) {
    mkdirSync(directory, { recursive: true });
    if (dockerfile) writeFileSync(path.join(directory, "Dockerfile"), "FROM scratch\n");
    if (version !== null) writeFileSync(path.join(directory, "package.json"), JSON.stringify({ version }));
    return directory;
  }
  const TYR = `tyr-admission-controller:${TYR_VERSION}`, LATCHFLO = `latchflo-control-plane:${LATCHFLO_VERSION}`;
  const images = { MOFLUX_TYR_IMAGE: TYR, MOFLUX_LATCHFLO_IMAGE: LATCHFLO };

  describe("command", () => {
    test("runs a command from the root and returns what it printed", () => {
      const result = command("docker", ["where"], { quiet: true });
      assert.deepEqual([result.status, result.stdout.trim()], [0, realpathSync(root)]);
      assert.deepEqual(calls(logs.docker), ["where"]);
    });

    test("a quiet command that fails is an error with what it printed, and its stderr comes first", () => {
      process.env.TF_DOCKER_SCENARIO = "no-daemon";
      assert.throws(() => command("docker", ["info"], { quiet: true }), { message: "docker info failed with exit code 1: the daemon is not running\n" });
      process.env.TF_DOCKER_SCENARIO = "on-stdout";
      assert.throws(() => command("docker", ["compose", "ps"], { quiet: true }), { message: "docker compose ps failed with exit code 2: said on stdout\n" });
      process.env.TF_DOCKER_SCENARIO = "silent";
      assert.throws(() => command("docker", ["info"], { quiet: true }), { message: "docker info failed with exit code 3: <no output>" });
    });

    test("a command whose output goes to the terminal fails without repeating it", () => {
      process.env.TF_DOCKER_SCENARIO = "silent";
      assert.throws(() => command("docker", ["pull", "image"]), { message: "docker pull image failed with exit code 3" });
    });

    test("a failure that is allowed is returned", () => {
      process.env.TF_DOCKER_SCENARIO = "no-daemon";
      const result = command("docker", ["info"], { quiet: true, allowFailure: true });
      assert.deepEqual([result.status, result.stderr], [1, "the daemon is not running\n"]);
    });

    test("a command that is not there is the engine's own error, allowed or not", () => {
      assert.throws(() => command("moflux-no-such-command", ["x"], { quiet: true, allowFailure: true }), { code: "ENOENT" });
    });
  });

  describe("discoverLocalSource", () => {
    test("a source that is named is used, relative to the root or absolute", () => {
      const source = sourceTree(path.join(temp, "sources", "tyr"), TYR_VERSION);
      assert.equal(discoverLocalSource("tyr-admission-controller", TYR_VERSION, "../sources/tyr"), source);
      assert.equal(discoverLocalSource("tyr-admission-controller", TYR_VERSION, source), source);
    });

    test("a named source without a Dockerfile, or of another version, is refused", () => {
      const source = sourceTree(path.join(temp, "sources", "tyr"), "0.1.0", false);
      assert.throws(() => discoverLocalSource("tyr-admission-controller", TYR_VERSION, "../sources/tyr"), { message: `tyr-admission-controller source ${source} does not contain a Dockerfile` });
      sourceTree(source, "0.1.0");
      assert.throws(() => discoverLocalSource("tyr-admission-controller", TYR_VERSION, "../sources/tyr"), { message: `tyr-admission-controller source ${source} must be version ${TYR_VERSION}; got 0.1.0` });
      rmSync(path.join(source, "package.json"));
      assert.throws(() => discoverLocalSource("tyr-admission-controller", TYR_VERSION, "../sources/tyr"), { message: `tyr-admission-controller source ${source} must be version ${TYR_VERSION}; got unknown` });
    });

    test("with none named, a directory beside the root is found by the repository's name, alone or as a prefix", () => {
      assert.equal(discoverLocalSource("tyr-admission-controller", TYR_VERSION), null);
      const exact = sourceTree(path.join(temp, "tyr-admission-controller"), TYR_VERSION);
      assert.equal(discoverLocalSource("tyr-admission-controller", TYR_VERSION), exact);
      const prefixed = sourceTree(path.join(temp, "latchflo-control-plane-main"), LATCHFLO_VERSION);
      assert.equal(discoverLocalSource("latchflo-control-plane", LATCHFLO_VERSION), prefixed);
    });

    test("only a directory with a Dockerfile and the expected version counts, and two that count are no answer", () => {
      sourceTree(path.join(temp, "tyr-admission-controller"), "0.34.0");
      sourceTree(path.join(temp, "tyr-admission-controller-next"), TYR_VERSION, false);
      writeFileSync(path.join(temp, "tyr-admission-controller-note"), "a file, not a source tree");
      assert.equal(discoverLocalSource("tyr-admission-controller", TYR_VERSION), null);
      const next = sourceTree(path.join(temp, "tyr-admission-controller-next"), TYR_VERSION);
      assert.equal(discoverLocalSource("tyr-admission-controller", TYR_VERSION), next);
      sourceTree(path.join(temp, "tyr-admission-controller"), TYR_VERSION);
      assert.equal(discoverLocalSource("tyr-admission-controller", TYR_VERSION), null);
    });
  });

  describe("validateImages", () => {
    test("images that are there are inspected, and nothing else is done", () => {
      validateImages(images);
      assert.deepEqual(calls(logs.docker), [`image inspect ${TYR}`, `image inspect ${LATCHFLO}`]);
    });

    test("an image the env file does not name is an error that names the file", () => {
      assert.throws(() => validateImages({ MOFLUX_TYR_IMAGE: TYR }), { message: `MOFLUX_LATCHFLO_IMAGE is missing from ${envFile}` });
      assert.throws(() => validateImages({ MOFLUX_LATCHFLO_IMAGE: LATCHFLO }), { message: `MOFLUX_TYR_IMAGE is missing from ${envFile}` });
    });

    test("an image of another version is refused before docker is asked, unless unpinned images are allowed", () => {
      const other = { ...images, MOFLUX_TYR_IMAGE: "registry.example.test/tyr:0.1.0" };
      assert.throws(() => validateImages(other), { message: `MOFLUX_TYR_IMAGE must reference ${TYR_VERSION}; got registry.example.test/tyr:0.1.0` });
      assert.throws(() => validateImages({ ...other, MOFLUX_ALLOW_UNPINNED_IMAGES: "TRUE" }), /must reference/);
      assert.deepEqual(calls(logs.docker), []);
      validateImages({ ...other, MOFLUX_ALLOW_UNPINNED_IMAGES: "true" });
      assert.deepEqual(calls(logs.docker), ["image inspect registry.example.test/tyr:0.1.0", `image inspect ${LATCHFLO}`]);
      assert.throws(() => validateImages({ ...images, MOFLUX_LATCHFLO_IMAGE: "x/latchflo:0.1.0" }), { message: `MOFLUX_LATCHFLO_IMAGE must reference ${LATCHFLO_VERSION}; got x/latchflo:0.1.0` });
    });

    test("a missing image is built from a source tree beside the root, or from the one the env file names", () => {
      process.env.TF_DOCKER_SCENARIO = "no-image";
      const tyr = sourceTree(path.join(temp, "tyr-admission-controller"), TYR_VERSION);
      const latchflo = sourceTree(path.join(temp, "sources", "latchflo"), LATCHFLO_VERSION);
      validateImages({ ...images, MOFLUX_LATCHFLO_SOURCE_DIR: "../sources/latchflo" });
      assert.deepEqual(calls(logs.docker), [`image inspect ${TYR}`, `build -t ${TYR} ${tyr}`, `image inspect ${LATCHFLO}`, `build -t ${LATCHFLO} ${latchflo}`]);
    });

    test("a named source that is refused stops the check", () => {
      process.env.TF_DOCKER_SCENARIO = "no-image";
      const source = sourceTree(path.join(temp, "sources", "tyr"), "0.2.0");
      assert.throws(() => validateImages({ ...images, MOFLUX_TYR_SOURCE_DIR: "../sources/tyr" }), { message: `tyr-admission-controller source ${source} must be version ${TYR_VERSION}; got 0.2.0` });
    });

    test("without a source the image is pulled, and one that cannot be is an error that says what to do", () => {
      process.env.TF_DOCKER_SCENARIO = "no-image";
      validateImages(images);
      assert.deepEqual(calls(logs.docker), [`image inspect ${TYR}`, `pull ${TYR}`, `image inspect ${LATCHFLO}`, `pull ${LATCHFLO}`]);
      process.env.TF_DOCKER_SCENARIO = "no-pull";
      assert.throws(() => validateImages(images), {
        message: `${TYR} is unavailable; place tyr-admission-controller ${TYR_VERSION} beside the benchmark, set MOFLUX_TYR_SOURCE_DIR, or make the licensed image available`,
      });
    });
  });

  describe("validatePrerequisites", () => {
    test("asks docker, compose, the daemon and openssl, then checks the images", () => {
      validatePrerequisites(images);
      assert.deepEqual(calls(logs.docker), ["--version", "compose version", "info", `image inspect ${TYR}`, `image inspect ${LATCHFLO}`]);
      assert.deepEqual(calls(logs.openssl), ["version"]);
    });

    test("a daemon that is not running stops the check before openssl and the images", () => {
      process.env.TF_DOCKER_SCENARIO = "no-daemon";
      assert.throws(() => validatePrerequisites(images), { message: "docker info failed with exit code 1: the daemon is not running\n" });
      assert.deepEqual(calls(logs.docker), ["--version", "compose version", "info"]);
      assert.deepEqual(calls(logs.openssl), []);
    });

    test("a missing docker or openssl command is the engine's own error", () => {
      process.env.PATH = path.join(temp, "empty-path");
      assert.throws(() => validatePrerequisites(images), { code: "ENOENT", syscall: "spawnSync docker" });
      const onlyDocker = path.join(temp, "only-docker");
      mkdirSync(onlyDocker, { recursive: true });
      writeFileSync(path.join(onlyDocker, "docker"), "#!/bin/sh\nexit 0\n");
      chmodSync(path.join(onlyDocker, "docker"), 0o755);
      process.env.PATH = onlyDocker;
      assert.throws(() => validatePrerequisites(images), { code: "ENOENT", syscall: "spawnSync openssl" });
    });
  });
});
