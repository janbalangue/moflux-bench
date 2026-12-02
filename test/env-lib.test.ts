import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import type { TestContext } from "node:test";
import {
  DEFAULT_LATCHFLO_IMAGE,
  DEFAULT_LOCAL_MODEL,
  DEFAULT_OLLAMA_IMAGE,
  DEFAULT_TYR_IMAGE,
  DEFAULT_VLLM_IMAGE,
  DEFAULT_VLLM_LATCHFLO_IMAGE,
  DEFAULT_VLLM_MODEL,
  DEFAULT_VLLM_MODEL_REVISION,
  DEFAULT_VLLM_SERVED_MODEL,
  DEFAULT_VLLM_TYR_IMAGE,
  LATCHFLO_VERSION,
  OLLAMA_VERSION,
  TYR_VERSION,
  VLLM_LATCHFLO_VERSION,
  VLLM_TYR_VERSION,
  VLLM_VERSION,
  ensureDemoEnv,
  imageMatchesVersion,
} from "../demo/env-lib.ts";

// Every file these tests write is in a temporary directory of its own.
const ENV_KEYS = [
  "MOFLUX_TYR_IMAGE", "MOFLUX_LATCHFLO_IMAGE", "MOFLUX_OLLAMA_IMAGE", "MOFLUX_LOCAL_MODEL", "MOFLUX_VLLM_IMAGE",
  "MOFLUX_VLLM_MODEL", "MOFLUX_VLLM_SERVED_MODEL", "MOFLUX_VLLM_MODEL_REVISION", "LATCHFLO_ADMIN_TOKEN",
  "LATCHFLO_AGENT_BOOTSTRAP_TOKEN", "TYR_ROUTING_SECRET", "MOFLUX_TYR_USER",
];

/** Runs the test with exactly these variables set, and puts the environment back afterward. */
function useEnvironment(t: TestContext, overrides: Record<string, string> = {}): void {
  const saved = new Map(ENV_KEYS.map((key) => [key, process.env[key]]));
  for (const key of ENV_KEYS) {
    if (key in overrides) process.env[key] = overrides[key];
    else delete process.env[key];
  }
  t.after(() => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

/** A path for an env file that does not exist yet, in a directory removed after the test. */
function envFile(t: TestContext, ...segments: string[]): string {
  const dir = mkdtempSync(path.join(tmpdir(), "moflux-test-env-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, ...segments, ".env");
}

const mode = (file: string) => (statSync(file).mode & 0o777).toString(8);
const maskTokens = (text: string) => text.replace(/(moflux-demo-(?:admin|bootstrap|routing))-[A-Za-z0-9_-]{43}/g, "$1-<token>");
const compatibility = `# Runtime compatibility: Tyr ${TYR_VERSION}, Latchflo ${LATCHFLO_VERSION}.`;
/** The lines a migration adds after the Latchflo image line. Each is inserted directly after it, so they end up reversed. */
const addedAfterLatchfloImage = [
  `MOFLUX_VLLM_MODEL_REVISION=${DEFAULT_VLLM_MODEL_REVISION}`,
  `MOFLUX_VLLM_SERVED_MODEL=${DEFAULT_VLLM_SERVED_MODEL}`,
  `MOFLUX_VLLM_MODEL=${DEFAULT_VLLM_MODEL}`,
  `MOFLUX_VLLM_IMAGE=${DEFAULT_VLLM_IMAGE}`,
  `MOFLUX_LOCAL_MODEL=${DEFAULT_LOCAL_MODEL}`,
  `MOFLUX_OLLAMA_IMAGE=${DEFAULT_OLLAMA_IMAGE}`,
];

describe("release pins", () => {
  test("each default image is tagged with its version", () => {
    assert.equal(DEFAULT_TYR_IMAGE, `tyr-admission-controller:${TYR_VERSION}`);
    assert.equal(DEFAULT_LATCHFLO_IMAGE, `latchflo-control-plane:${LATCHFLO_VERSION}`);
    assert.equal(DEFAULT_VLLM_TYR_IMAGE, `tyr-admission-controller:${VLLM_TYR_VERSION}`);
    assert.equal(DEFAULT_VLLM_LATCHFLO_IMAGE, `latchflo-control-plane:${VLLM_LATCHFLO_VERSION}`);
    assert.equal(DEFAULT_OLLAMA_IMAGE, `ollama/ollama:${OLLAMA_VERSION}`);
    assert.equal(DEFAULT_VLLM_IMAGE, `vllm/vllm-openai:v${VLLM_VERSION}`);
    for (const version of [TYR_VERSION, LATCHFLO_VERSION, VLLM_TYR_VERSION, VLLM_LATCHFLO_VERSION, OLLAMA_VERSION, VLLM_VERSION]) {
      assert.match(version, /^\d+\.\d+\.\d+$/);
    }
  });
});

describe("imageMatchesVersion", () => {
  test("matches the exact tag, with or without a leading v", () => {
    assert.equal(imageMatchesVersion(DEFAULT_TYR_IMAGE, TYR_VERSION), true);
    assert.equal(imageMatchesVersion(DEFAULT_VLLM_IMAGE, VLLM_VERSION), true);
    assert.equal(imageMatchesVersion(" tyr:v0.35.0 ", "0.35.0"), true);
    assert.equal(imageMatchesVersion("x:1.0.0", "1.0.0"), true);
  });

  test("refuses another version, a look-alike tag and anything that is not an image name", () => {
    assert.equal(imageMatchesVersion("tyr-admission-controller:0.15.1", "0.35.0"), false);
    assert.equal(imageMatchesVersion("tyr:0x35y0", "0.35.0"), false);
    assert.equal(imageMatchesVersion("tyr:0.35.0-rc1", "0.35.0"), false);
    assert.equal(imageMatchesVersion("0.35.0", "0.35.0"), false);
    assert.equal(imageMatchesVersion("x:10.0.0", "0.0.0"), false);
    for (const image of [null, undefined, 5]) assert.equal(imageMatchesVersion(image, "5"), false);
  });
});

describe("ensureDemoEnv, creating", () => {
  test("writes every value the environment names", (t) => {
    const fixed = Object.fromEntries(ENV_KEYS.map((key) => [key, `fixed-${key.toLowerCase()}`]));
    useEnvironment(t, fixed);
    const printed = t.mock.method(console, "log", () => {});
    const file = envFile(t, "nested", "deeper");

    const result = ensureDemoEnv(file);

    assert.deepEqual(result, { created: true, file, values: fixed });
    assert.equal(readFileSync(file, "utf8"), [
      "# Generated by moflux-bench. This file is local-only and ignored by Git.",
      compatibility,
      ...ENV_KEYS.map((key) => `${key}=${fixed[key]}`),
      "",
    ].join("\n"));
    assert.equal(mode(file), "600");
    assert.deepEqual(printed.mock.calls.map((call) => call.arguments), [
      [`Created ${path.relative(process.cwd(), file)} for Tyr ${TYR_VERSION} + Latchflo ${LATCHFLO_VERSION}.`],
    ]);
  });

  test("uses the release defaults and fresh tokens when the environment names nothing", (t) => {
    useEnvironment(t);
    const printed = t.mock.method(console, "log", () => {});
    const file = envFile(t);

    const result = ensureDemoEnv(file, { quiet: true });

    assert.equal(result.created, true);
    const text = readFileSync(file, "utf8");
    assert.equal(maskTokens(text), [
      "# Generated by moflux-bench. This file is local-only and ignored by Git.",
      compatibility,
      `MOFLUX_TYR_IMAGE=${DEFAULT_TYR_IMAGE}`,
      `MOFLUX_LATCHFLO_IMAGE=${DEFAULT_LATCHFLO_IMAGE}`,
      `MOFLUX_OLLAMA_IMAGE=${DEFAULT_OLLAMA_IMAGE}`,
      `MOFLUX_LOCAL_MODEL=${DEFAULT_LOCAL_MODEL}`,
      `MOFLUX_VLLM_IMAGE=${DEFAULT_VLLM_IMAGE}`,
      `MOFLUX_VLLM_MODEL=${DEFAULT_VLLM_MODEL}`,
      `MOFLUX_VLLM_SERVED_MODEL=${DEFAULT_VLLM_SERVED_MODEL}`,
      `MOFLUX_VLLM_MODEL_REVISION=${DEFAULT_VLLM_MODEL_REVISION}`,
      "LATCHFLO_ADMIN_TOKEN=moflux-demo-admin-<token>",
      "LATCHFLO_AGENT_BOOTSTRAP_TOKEN=moflux-demo-bootstrap-<token>",
      "TYR_ROUTING_SECRET=moflux-demo-routing-<token>",
      "MOFLUX_TYR_USER=0:0",
      "",
    ].join("\n"));
    // Three tokens, each its own 32 random bytes.
    assert.equal(new Set(text.match(/moflux-demo-\w+-[A-Za-z0-9_-]{43}/g)).size, 3);
    assert.equal(printed.mock.callCount(), 0);
  });

  test("a second call finds the file current and leaves it alone", (t) => {
    useEnvironment(t);
    t.mock.method(console, "log", () => {});
    const file = envFile(t);
    ensureDemoEnv(file);
    const text = readFileSync(file, "utf8");
    assert.deepEqual(ensureDemoEnv(file), { created: false, updated: false, file });
    assert.equal(readFileSync(file, "utf8"), text);
  });
});

describe("ensureDemoEnv, migrating", () => {
  /** Writes `lines` as the env file, migrates it, and returns the result with the new text. */
  function migrate(t: TestContext, lines: string[], environment: Record<string, string> = {}) {
    useEnvironment(t, environment);
    const file = envFile(t);
    writeFileSync(file, lines.join("\n"));
    const result = ensureDemoEnv(file, { quiet: true });
    return { file, result, text: readFileSync(file, "utf8") };
  }

  test("moves an old release's default images to the current pins and adds what it lacked", (t) => {
    const { file, result, text } = migrate(t, [
      "# Generated by moflux-bench. This file is local-only and ignored by Git.",
      "# Runtime compatibility: Tyr 0.15.1, Latchflo 0.4.2.",
      "MOFLUX_TYR_IMAGE=tyr-admission-controller:0.15.1",
      "MOFLUX_LATCHFLO_IMAGE=latchflo-control-plane:0.4.2",
      "LATCHFLO_ADMIN_TOKEN=preserve-admin",
      "LATCHFLO_AGENT_BOOTSTRAP_TOKEN=preserve-bootstrap",
      "MOFLUX_TYR_USER=0:0",
      "",
    ]);
    assert.deepEqual(result, { created: false, updated: true, file });
    assert.equal(maskTokens(text), [
      "# Generated by moflux-bench. This file is local-only and ignored by Git.",
      compatibility,
      `MOFLUX_TYR_IMAGE=${DEFAULT_TYR_IMAGE}`,
      `MOFLUX_LATCHFLO_IMAGE=${DEFAULT_LATCHFLO_IMAGE}`,
      ...addedAfterLatchfloImage,
      "LATCHFLO_ADMIN_TOKEN=preserve-admin",
      "LATCHFLO_AGENT_BOOTSTRAP_TOKEN=preserve-bootstrap",
      "TYR_ROUTING_SECRET=moflux-demo-routing-<token>",
      "MOFLUX_TYR_USER=0:0",
      "",
    ].join("\n"));
    assert.equal(mode(file), "600");
    assert.deepEqual(ensureDemoEnv(file, { quiet: true }), { created: false, updated: false, file });
  });

  test("says so unless told to be quiet", (t) => {
    useEnvironment(t);
    const printed = t.mock.method(console, "log", () => {});
    const file = envFile(t);
    writeFileSync(file, "MOFLUX_TYR_IMAGE=tyr-admission-controller:0.31.0\n");
    ensureDemoEnv(file);
    assert.deepEqual(printed.mock.calls.map((call) => call.arguments), [
      [`Updated local default image tags in ${path.relative(process.cwd(), file)}.`],
    ]);
  });

  test("keeps the tokens and the routing secret an operator already has", (t) => {
    const { text } = migrate(t, [
      "# Runtime compatibility: Tyr 0.31.0, Latchflo 0.18.0.",
      "MOFLUX_TYR_IMAGE=tyr-admission-controller:0.31.0",
      "MOFLUX_LATCHFLO_IMAGE=latchflo-control-plane:0.18.0",
      "LATCHFLO_ADMIN_TOKEN=preserve-admin",
      "LATCHFLO_AGENT_BOOTSTRAP_TOKEN=preserve-bootstrap",
      "TYR_ROUTING_SECRET=preserve-routing-secret-at-least-32-characters",
      "",
    ]);
    assert.equal(text, [
      compatibility,
      `MOFLUX_TYR_IMAGE=${DEFAULT_TYR_IMAGE}`,
      `MOFLUX_LATCHFLO_IMAGE=${DEFAULT_LATCHFLO_IMAGE}`,
      ...addedAfterLatchfloImage,
      "LATCHFLO_ADMIN_TOKEN=preserve-admin",
      "LATCHFLO_AGENT_BOOTSTRAP_TOKEN=preserve-bootstrap",
      "TYR_ROUTING_SECRET=preserve-routing-secret-at-least-32-characters",
      "",
    ].join("\n"));
  });

  test("never replaces an image or a model the operator chose", (t) => {
    const lines = [
      "MOFLUX_TYR_IMAGE=registry.example/tyr@sha256:abc",
      "MOFLUX_LATCHFLO_IMAGE=registry.example/latchflo@sha256:def",
      "MOFLUX_OLLAMA_IMAGE=registry.example/ollama@sha256:aaa",
      "MOFLUX_LOCAL_MODEL=llama3.2:1b",
      "MOFLUX_VLLM_IMAGE=registry.example/vllm@sha256:bbb",
      "MOFLUX_VLLM_MODEL=Example/Model",
      "MOFLUX_VLLM_SERVED_MODEL=moflux-vllm",
      "MOFLUX_VLLM_MODEL_REVISION=0123456789012345678901234567890123456789",
      "LATCHFLO_ADMIN_TOKEN=custom-admin",
      "LATCHFLO_AGENT_BOOTSTRAP_TOKEN=custom-bootstrap",
      "TYR_ROUTING_SECRET=custom-routing-secret-with-at-least-32-chars",
      "",
    ];
    const { file, result, text } = migrate(t, lines);
    assert.deepEqual(result, { created: false, updated: false, file });
    assert.equal(text, lines.join("\n"));
  });

  test("updates a default image tagged with a leading v, whatever the repository's own style", (t) => {
    const { text } = migrate(t, [
      "MOFLUX_TYR_IMAGE=tyr-admission-controller:v0.31.0",
      "MOFLUX_LATCHFLO_IMAGE=latchflo-control-plane:v0.18.0",
      "MOFLUX_OLLAMA_IMAGE=ollama/ollama:0.1.0",
      "MOFLUX_VLLM_IMAGE=vllm/vllm-openai:v0.1.0",
      "",
    ]);
    assert.equal(maskTokens(text), [
      `MOFLUX_TYR_IMAGE=${DEFAULT_TYR_IMAGE}`,
      `MOFLUX_LATCHFLO_IMAGE=${DEFAULT_LATCHFLO_IMAGE}`,
      `MOFLUX_VLLM_MODEL_REVISION=${DEFAULT_VLLM_MODEL_REVISION}`,
      `MOFLUX_VLLM_SERVED_MODEL=${DEFAULT_VLLM_SERVED_MODEL}`,
      `MOFLUX_VLLM_MODEL=${DEFAULT_VLLM_MODEL}`,
      `MOFLUX_LOCAL_MODEL=${DEFAULT_LOCAL_MODEL}`,
      `MOFLUX_OLLAMA_IMAGE=${DEFAULT_OLLAMA_IMAGE}`,
      `MOFLUX_VLLM_IMAGE=${DEFAULT_VLLM_IMAGE}`,
      "TYR_ROUTING_SECRET=moflux-demo-routing-<token>",
      "",
    ].join("\n"));
  });

  test("takes the routing secret from the environment when the file has none", (t) => {
    const { text } = migrate(t, ["LATCHFLO_AGENT_BOOTSTRAP_TOKEN=b", ""], { TYR_ROUTING_SECRET: "from-the-environment" });
    assert.match(text, /^LATCHFLO_AGENT_BOOTSTRAP_TOKEN=b\nTYR_ROUTING_SECRET=from-the-environment$/m);
  });

  test("appends what is missing when the file has no line to put it after", (t) => {
    const appended = [
      `MOFLUX_OLLAMA_IMAGE=${DEFAULT_OLLAMA_IMAGE}`,
      `MOFLUX_LOCAL_MODEL=${DEFAULT_LOCAL_MODEL}`,
      `MOFLUX_VLLM_IMAGE=${DEFAULT_VLLM_IMAGE}`,
      `MOFLUX_VLLM_MODEL=${DEFAULT_VLLM_MODEL}`,
      `MOFLUX_VLLM_SERVED_MODEL=${DEFAULT_VLLM_SERVED_MODEL}`,
      `MOFLUX_VLLM_MODEL_REVISION=${DEFAULT_VLLM_MODEL_REVISION}`,
    ];
    // No trailing newline and no Latchflo image line.
    const short = migrate(t, ["LATCHFLO_ADMIN_TOKEN=a"]);
    assert.equal(maskTokens(short.text), ["LATCHFLO_ADMIN_TOKEN=a", ...appended, "TYR_ROUTING_SECRET=moflux-demo-routing-<token>", ""].join("\n"));
    const empty = migrate(t, [""]);
    assert.equal(maskTokens(empty.text), ["", ...appended, "TYR_ROUTING_SECRET=moflux-demo-routing-<token>", ""].join("\n"));
    const secretKept = migrate(t, [`MOFLUX_TYR_IMAGE=${DEFAULT_TYR_IMAGE}`, "TYR_ROUTING_SECRET=kept", ""]);
    assert.equal(secretKept.text, [`MOFLUX_TYR_IMAGE=${DEFAULT_TYR_IMAGE}`, "TYR_ROUTING_SECRET=kept", ...appended, ""].join("\n"));
  });
});
