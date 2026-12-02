import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { retainDiagnostics } from "../demo/diagnostics-lib.ts";

const mode = (file: string) => (statSync(file).mode & 0o777).toString(8);

describe("retainDiagnostics", () => {
  test("saves what it can, records what failed, and redacts both", async (t) => {
    const directory = path.join(mkdtempSync(path.join(tmpdir(), "moflux-test-diagnostics-")), "capture");
    t.after(() => rmSync(path.dirname(directory), { recursive: true, force: true }));

    const manifest = await retainDiagnostics({
      directory,
      secrets: ["literal-secret", "", null],
      collectors: {
        "logs.txt": async () => "grant expired; literal-secret; Bearer another-secret",
        "grants.json": () => ({ grantId: "g1", tokenBudget: 262144, agentToken: "hidden" }),
        "failed.json": async () => { throw new Error("offline literal-secret"); },
        "undefined.json": () => undefined,
        "null.json": () => null,
      },
    });

    assert.deepEqual(manifest.entries, [
      { file: "logs.txt", status: "saved" },
      { file: "grants.json", status: "saved" },
      { file: "failed.json", status: "failed", error: "Error: offline [REDACTED]" },
      { file: "undefined.json", status: "failed", error: "TypeError: Cannot read properties of undefined (reading 'split')" },
      { file: "null.json", status: "saved" },
    ]);
    assert.ok(!Number.isNaN(Date.parse(manifest.capturedAt)));
    assert.deepEqual(readdirSync(directory).sort(), ["grants.json", "logs.txt", "manifest.json", "null.json"]);
    assert.equal(readFileSync(path.join(directory, "logs.txt"), "utf8"), "grant expired; [REDACTED]; Bearer [REDACTED]\n");
    assert.equal(
      readFileSync(path.join(directory, "grants.json"), "utf8"),
      '{\n  "grantId": "g1",\n  "tokenBudget": 262144,\n  "agentToken": "[REDACTED]"\n}\n',
    );
    assert.equal(readFileSync(path.join(directory, "null.json"), "utf8"), "null\n");
    assert.equal(readFileSync(path.join(directory, "manifest.json"), "utf8"), `${JSON.stringify(manifest, null, 2)}\n`);
  });

  test("keeps the capture private to its owner", async (t) => {
    const directory = path.join(mkdtempSync(path.join(tmpdir(), "moflux-test-diagnostics-")), "capture");
    t.after(() => rmSync(path.dirname(directory), { recursive: true, force: true }));
    await retainDiagnostics({ directory, collectors: { "logs.txt": () => "text" } });
    assert.equal(mode(directory), "700");
    assert.equal(mode(path.join(directory, "logs.txt")), "600");
    assert.equal(mode(path.join(directory, "manifest.json")), "600");
  });

  test("creates nested directories and writes a manifest when there is nothing to collect", async (t) => {
    const root = mkdtempSync(path.join(tmpdir(), "moflux-test-diagnostics-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const directory = path.join(root, "nested", "deeper");
    const manifest = await retainDiagnostics({ directory, collectors: {} });
    assert.deepEqual(manifest.entries, []);
    assert.deepEqual(readdirSync(directory), ["manifest.json"]);
  });
});
