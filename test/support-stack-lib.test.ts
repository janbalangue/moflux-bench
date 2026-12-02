import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createTcpServer } from "node:net";
import type { Server, Socket } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import type { TestContext } from "node:test";
import { encodeCommand, RedisClient } from "../arms/redis-client.ts";
import {
  browserCommand,
  flushRedis,
  grafanaAuthHeader,
  grafanaDashboardUrl,
  supportStack,
  waitForHealth,
  waitForUrl,
} from "../demo/support-stack-lib.ts";
import type { SupportStackOptions } from "../demo/support-stack-lib.ts";

// Every expected message, command and request here was recorded from the code as it stood in the JavaScript run-demo script at v0.54.0.
//
// Nothing here reaches a real service. Every address is a stand-in on a port of its own, docker and the browser are
// scripts that log how they were called, and Redis is a socket that sends one reply. No test asks flushRedis for its
// default client, which would be a Redis on this machine's port 6379.

const temp = mkdtempSync(path.join(tmpdir(), "moflux-test-support-stack-"));
after(() => rmSync(temp, { recursive: true, force: true }));

const DASHBOARD = "/api/dashboards/uid/moflux-bench";
const DASHBOARD_PAGE = "/d/moflux-bench/moflux-benchmark-harness?orgId=1&refresh=5s";
const ADMIN = "Basic YWRtaW46YWRtaW4=";

/** Listens on a port of its own and returns it. The server is closed, with whatever is still connected to it, when the test ends. */
async function listening(t: TestContext, server: Server): Promise<number> {
  const sockets = new Set<Socket>();
  server.on("connection", (socket) => { sockets.add(socket); socket.on("close", () => sockets.delete(socket)); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => {
    for (const socket of sockets) socket.destroy();
    server.close(() => resolve());
  }));
  const address = server.address();
  assert.ok(address !== null && typeof address === "object");
  return address.port;
}

/** A port nothing listens on: one that was bound and released. */
async function closedPort(): Promise<number> {
  const probe = createTcpServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const address = probe.address();
  assert.ok(address !== null && typeof address === "object");
  await new Promise<void>((resolve) => { probe.close(() => resolve()); });
  return address.port;
}

/** One request a stand-in service received. */
interface Seen {
  service: string;
  method: string;
  url: string;
  authorization: string | undefined;
  contentType: string | undefined;
  body: string;
}
const asked = (requests: readonly Seen[]) => requests.map((request) => `${request.service} ${request.method} ${request.url}`);

/**
 * An HTTP stand-in: 200 on the paths it has, 404 elsewhere, and a record of every request. `failFirst` answers 503
 * that many times first, and a request for a path in `dropped` has its connection cut. The paths are read on every
 * request, so a test can add one while the service runs.
 */
function service(name: string, paths: readonly string[], requests: Seen[], failFirst = 0, dropped: readonly string[] = []) {
  let failures = failFirst;
  return createServer((request, response) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk: string) => { body += chunk; });
    request.on("end", () => {
      const url = request.url ?? "";
      requests.push({ service: name, method: request.method ?? "", url, authorization: request.headers.authorization, contentType: request.headers["content-type"], body });
      if (failures > 0) { failures -= 1; response.writeHead(503).end(); return; }
      if (dropped.includes(url)) { request.socket.destroy(); return; }
      response.writeHead(paths.includes(url) ? 200 : 404).end("{}");
    });
  });
}

/** The message of what `run` rejects with, and of that error's cause. */
async function failure(run: () => Promise<unknown>): Promise<{ message: string; cause: unknown }> {
  try {
    await run();
  } catch (error) {
    assert.ok(error instanceof Error);
    return { message: error.message, cause: error.cause };
  }
  return assert.fail("expected a rejection");
}
const causeMessage = (cause: unknown) => (cause instanceof Error ? cause.message : cause);
const thrice = <Value>(value: Value): Value[] => [value, value, value];

describe("waitForUrl and waitForHealth", () => {
  test("resolve as soon as the address answers", async (t) => {
    const requests: Seen[] = [];
    const base = `http://127.0.0.1:${await listening(t, service("s", ["/ok", "/healthz"], requests))}`;
    assert.equal(await waitForUrl(`${base}/ok`, 500), true);
    assert.equal(await waitForHealth(base, 500), true);
    assert.deepEqual(asked(requests), ["s GET /ok", "s GET /healthz"]);
  });

  test("keep asking through failures", async (t) => {
    const requests: Seen[] = [];
    const base = `http://127.0.0.1:${await listening(t, service("s", ["/healthz"], requests, 2))}`;
    assert.equal(await waitForHealth(base, 3000), true);
    assert.deepEqual(asked(requests), ["s GET /healthz", "s GET /healthz", "s GET /healthz"]);
  });

  test("give up with the last status the address answered", async (t) => {
    const base = `http://127.0.0.1:${await listening(t, service("s", [], []))}`;
    assert.deepEqual(await failure(() => waitForUrl(`${base}/missing`, 100)),
      { message: `${base}/missing never became healthy (last HTTP status 404)`, cause: undefined });
  });

  test("give up with the connection's error when nothing listens", async () => {
    const base = `http://127.0.0.1:${await closedPort()}`;
    assert.equal((await failure(() => waitForHealth(base, 100))).message, `${base}/healthz never became healthy (fetch failed)`);
  });

  test("a time limit that has already passed fails without asking", async (t) => {
    const requests: Seen[] = [];
    const base = `http://127.0.0.1:${await listening(t, service("s", ["/ok"], requests))}`;
    assert.equal((await failure(() => waitForUrl(`${base}/ok`, 0))).message, `${base}/ok never became healthy (connection failed)`);
    assert.deepEqual(requests, []);
  });
});

describe("Grafana's header, dashboard address and opener", () => {
  test("the header is basic auth over the credentials' UTF-8 bytes", () => {
    assert.equal(grafanaAuthHeader("admin:admin"), ADMIN);
    assert.equal(grafanaAuthHeader("viewer:secret"), "Basic dmlld2VyOnNlY3JldA==");
    assert.equal(grafanaAuthHeader("user:pässword"), "Basic dXNlcjpww6Rzc3dvcmQ=");
    assert.equal(grafanaAuthHeader(""), "Basic ");
  });

  test("the dashboard is addressed from the server's root, whatever path the address carries", () => {
    assert.equal(grafanaDashboardUrl("http://localhost:3000"), `http://localhost:3000${DASHBOARD_PAGE}`);
    assert.equal(grafanaDashboardUrl("http://localhost:3000/"), `http://localhost:3000${DASHBOARD_PAGE}`);
    assert.equal(grafanaDashboardUrl("http://[::1]:3000"), `http://[::1]:3000${DASHBOARD_PAGE}`);
    assert.equal(grafanaDashboardUrl("https://grafana.example.test/team"), `https://grafana.example.test${DASHBOARD_PAGE}`);
    assert.throws(() => grafanaDashboardUrl("not a url"), { name: "TypeError", message: "Invalid URL" });
  });

  test("a browser command that was given opens the page on every platform", () => {
    for (const platform of ["darwin", "win32", "linux"] as const) {
      assert.deepEqual(browserCommand("http://g/d", "/opt/browser", platform), { command: "/opt/browser", argv: ["http://g/d"] });
    }
  });

  test("without one, each platform's own opener is used, and Windows gets the address quoted after an empty title", () => {
    assert.deepEqual(browserCommand("http://g/d", undefined, "darwin"), { command: "open", argv: ["http://g/d"] });
    assert.deepEqual(browserCommand("http://g/d", "", "win32"), { command: "cmd", argv: ["/c", "start", "", '"http://g/d"'] });
    assert.deepEqual(browserCommand("http://g/d", undefined, "linux"), { command: "xdg-open", argv: ["http://g/d"] });
    assert.deepEqual(browserCommand("http://g/d", undefined, "freebsd"), { command: "xdg-open", argv: ["http://g/d"] });
    assert.equal(browserCommand("http://g/d", undefined).argv.at(-1)?.includes("http://g/d"), true, "the platform defaults to this one");
  });
});

// The stack is started and opened through a stand-in docker and a stand-in browser: scripts that log their arguments
// and the directory they were run from, and fail when told to, so neither Docker nor a browser is needed.
describe("supportStack", { skip: process.platform === "win32" }, () => {
  const bin = path.join(temp, "bin");
  const browser = path.join(temp, "stand-in-browser");
  const logs = { docker: path.join(temp, "docker.log"), browser: path.join(temp, "browser.log"), cwd: path.join(temp, "cwd.log") };
  const KEYS = ["PATH", "STACK_DOCKER_LOG", "STACK_BROWSER_LOG", "STACK_CWD_LOG", "STACK_DOCKER_FAILS", "STACK_BROWSER_FAILS"];
  const saved = KEYS.map((key): [string, string | undefined] => [key, process.env[key]]);
  let withDocker = "";

  before(() => {
    mkdirSync(bin);
    writeFileSync(path.join(bin, "docker"), [
      "#!/bin/sh",
      'echo "$@" >> "$STACK_DOCKER_LOG"',
      'pwd -P >> "$STACK_CWD_LOG"',
      'case "$*" in *" ps"*) echo "compose ps output";; *logs*) echo "log line of $7";; esac',
      'if [ -n "$STACK_DOCKER_FAILS" ]; then case "$*" in *"$STACK_DOCKER_FAILS"*) echo "stand-in docker failure" >&2; exit 1;; esac; fi',
      "exit 0",
      "",
    ].join("\n"));
    writeFileSync(browser, [
      "#!/bin/sh",
      'echo "$@" >> "$STACK_BROWSER_LOG"',
      'pwd -P >> "$STACK_CWD_LOG"',
      'if [ -n "$STACK_BROWSER_FAILS" ]; then echo "stand-in browser failure" >&2; exit 1; fi',
      "exit 0",
      "",
    ].join("\n"));
    chmodSync(path.join(bin, "docker"), 0o755);
    chmodSync(browser, 0o755);
    withDocker = `${bin}${path.delimiter}${process.env.PATH ?? ""}`;
    process.env.STACK_DOCKER_LOG = logs.docker;
    process.env.STACK_BROWSER_LOG = logs.browser;
    process.env.STACK_CWD_LOG = logs.cwd;
  });
  after(() => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  const logged = (file: string) => readFileSync(file, "utf8").split("\n").filter(Boolean);
  const UP = "compose -f /repo/demo/compose.yaml up -d --force-recreate telemetry-relay prometheus grafana redis";
  const DIAGNOSTICS = [
    "compose -f /repo/demo/compose.yaml ps",
    "compose -f /repo/demo/compose.yaml logs --no-color --tail=100 telemetry-relay",
    "compose -f /repo/demo/compose.yaml logs --no-color --tail=100 grafana",
  ];
  const SHOWN = "docker compose ps:\ncompose ps output\n\ntelemetry-relay logs:\nlog line of telemetry-relay\n\ngrafana logs:\nlog line of grafana";
  const NOT_READY = "The public demo support stack did not become ready.";
  const READY = "✓ Telemetry relay, Prometheus, Grafana, and Redis are ready";

  /**
   * One test's stand-ins: the three services, the requests they saw, empty command logs, and options that point a
   * stack at all of it. `paths` lists what each service answers; a service left out answers what a ready one does.
   */
  async function standIns(t: TestContext, paths: { relay?: string[]; prometheus?: string[]; grafana?: string[]; grafanaDrops?: string[] } = {}, change: Partial<SupportStackOptions> = {}) {
    const requests: Seen[] = [];
    const relay = paths.relay ?? ["/healthz"];
    const relayPort = await listening(t, service("relay", relay, requests));
    const prometheusPort = await listening(t, service("prometheus", paths.prometheus ?? ["/-/ready"], requests));
    const grafanaPort = await listening(t, service("grafana", paths.grafana ?? ["/api/health", DASHBOARD, "/api/annotations"], requests, 0, paths.grafanaDrops));
    for (const file of Object.values(logs)) writeFileSync(file, "");
    delete process.env.STACK_DOCKER_FAILS;
    delete process.env.STACK_BROWSER_FAILS;
    process.env.PATH = withDocker;
    const options: SupportStackOptions = {
      root: temp,
      composeFile: "/repo/demo/compose.yaml",
      telemetryRelayUrl: `http://127.0.0.1:${relayPort}`,
      prometheusUrl: `http://127.0.0.1:${prometheusPort}`,
      grafana: `http://127.0.0.1:${grafanaPort}`,
      grafanaAuth: "admin:admin",
      openGrafana: true,
      startSupportStack: true,
      supportStackTimeoutMs: 100,
      browser,
      ...change,
    };
    return { requests, relay, options, page: `${options.grafana}${DASHBOARD_PAGE}` };
  }

  /** Runs `run` with the console captured: each line as its text without colors or indentation, a warning marked as one. */
  async function said(t: TestContext, run: () => Promise<unknown>): Promise<string[]> {
    const lines: string[] = [];
    const plain = (line: unknown) => String(line).replace(/\u001b\[\d+m/g, "").trim();
    const log = t.mock.method(console, "log", (line: unknown) => { lines.push(plain(line)); });
    const warn = t.mock.method(console, "warn", (line: unknown) => { lines.push(`warning: ${plain(line)}`); });
    try { await run(); } finally { log.mock.restore(); warn.mock.restore(); }
    return lines;
  }

  test("starts the stack, waits for each service in turn, then opens the dashboard, and does all of it once", async (t) => {
    const { requests, options, page } = await standIns(t);
    const stack = supportStack(options);
    const lines = await said(t, async () => { await stack.ensure(); await stack.ensure(); });
    assert.deepEqual(lines, [READY, `✓ Opened Grafana dashboard: ${page}`]);
    assert.deepEqual(logged(logs.docker), ["info", "compose version", UP]);
    assert.deepEqual(asked(requests), ["relay GET /healthz", "prometheus GET /-/ready", "grafana GET /api/health", `grafana GET ${DASHBOARD}`]);
    assert.deepEqual(requests.map((request) => request.authorization), [undefined, undefined, undefined, ADMIN], "only the dashboard is asked for with credentials");
    assert.deepEqual(logged(logs.browser), [page]);
    assert.deepEqual([...new Set(logged(logs.cwd))], [realpathSync(temp)], "docker and the browser are run from the root");
  });

  test("the ready line is green, and a line that could not open the dashboard is yellow", async (t) => {
    const { options, page } = await standIns(t, {}, { browser: "/nonexistent/stand-in-browser" });
    const lines: string[] = [];
    const log = t.mock.method(console, "log", (line: unknown) => { lines.push(String(line)); });
    const warn = t.mock.method(console, "warn", (line: unknown) => { lines.push(String(line)); });
    try { await supportStack(options).ensure(); } finally { log.mock.restore(); warn.mock.restore(); }
    assert.deepEqual(lines, [
      `\u001b[32m   ${READY}\u001b[0m`,
      "\u001b[33m   ! Could not open Grafana automatically (spawnSync /nonexistent/stand-in-browser ENOENT)\u001b[0m",
      `\u001b[33m     Open ${page}\u001b[0m`,
    ]);
  });

  test("a stack managed elsewhere is waited for and opened, not started", async (t) => {
    const { requests, options, page } = await standIns(t, {}, { startSupportStack: false });
    assert.deepEqual(await said(t, () => supportStack(options).ensure()), [READY, `✓ Opened Grafana dashboard: ${page}`]);
    assert.deepEqual(logged(logs.docker), []);
    assert.equal(requests.length, 4);
  });

  test("the dashboard is not opened when the walkthrough was told not to", async (t) => {
    const { options } = await standIns(t, {}, { openGrafana: false });
    assert.deepEqual(await said(t, () => supportStack(options).ensure()), [READY]);
    assert.deepEqual(logged(logs.browser), []);
  });

  test("the browser command is trimmed, and other credentials are sent as given", async (t) => {
    const { requests, options, page } = await standIns(t, {}, { browser: `  ${browser}  `, grafanaAuth: "viewer:secret" });
    await said(t, () => supportStack(options).ensure());
    assert.deepEqual(logged(logs.browser), [page]);
    assert.equal(requests.at(-1)?.authorization, "Basic dmlld2VyOnNlY3JldA==");
  });

  test("a browser that fails is reported with the address to open by hand, and the stack still counts as ready", async (t) => {
    const { options, page } = await standIns(t);
    process.env.STACK_BROWSER_FAILS = "1";
    const stack = supportStack(options);
    assert.deepEqual(await said(t, () => stack.ensure()), [
      READY,
      "warning: ! Could not open Grafana automatically (stand-in browser failure)",
      `warning: Open ${page}`,
    ]);
    assert.deepEqual(await said(t, () => stack.ensure()), [], "a later call does not try the browser again");
  });

  test("a service that never answers fails the start with what docker shows of the stack, and the next call starts over", async (t) => {
    const { requests, relay, options, page } = await standIns(t, { relay: [] });
    const stack = supportStack(options);
    const failed = await failure(() => stack.ensure());
    assert.equal(failed.message, `${NOT_READY} The demo attempted to start the support stack automatically.\n\n${SHOWN}`);
    assert.equal(causeMessage(failed.cause), `${options.telemetryRelayUrl}/healthz never became healthy (last HTTP status 404)`);
    assert.deepEqual(logged(logs.docker), ["info", "compose version", UP, ...DIAGNOSTICS]);
    assert.deepEqual([...new Set(asked(requests))], ["relay GET /healthz"], "the services after the one that failed are not asked");
    assert.deepEqual(logged(logs.browser), []);

    relay.push("/healthz");
    assert.deepEqual(await said(t, () => stack.ensure()), [READY, `✓ Opened Grafana dashboard: ${page}`]);
    assert.deepEqual(logged(logs.docker), ["info", "compose version", UP, ...DIAGNOSTICS, "info", "compose version", UP]);
  });

  test("each service is waited for by its own address", async (t) => {
    const prometheus = await standIns(t, { prometheus: [] });
    assert.equal(causeMessage((await failure(() => supportStack(prometheus.options).ensure())).cause),
      `${prometheus.options.prometheusUrl}/-/ready never became healthy (last HTTP status 404)`);
    const grafana = await standIns(t, { grafana: [DASHBOARD] });
    assert.equal(causeMessage((await failure(() => supportStack(grafana.options).ensure())).cause),
      `${grafana.options.grafana}/api/health never became healthy (last HTTP status 404)`);
    const down = await standIns(t, {}, { grafana: `http://127.0.0.1:${await closedPort()}` });
    assert.equal(causeMessage((await failure(() => supportStack(down.options).ensure())).cause),
      `${down.options.grafana}/api/health never became healthy (fetch failed)`);
  });

  test("a Grafana without the dashboard fails the start, and with startup disabled the failure says so", async (t) => {
    const { requests, options } = await standIns(t, { grafana: ["/api/health"] }, { startSupportStack: false });
    const failed = await failure(() => supportStack(options).ensure());
    assert.equal(failed.message, `${NOT_READY} Automatic stack startup was disabled with --no-stack-start.\n\n${SHOWN}`);
    assert.equal(causeMessage(failed.cause), "Grafana dashboard moflux-bench was not provisioned (last HTTP status 404)");
    assert.deepEqual(logged(logs.docker), DIAGNOSTICS, "docker is still asked what the stack looks like");
    assert.equal(requests.at(-1)?.authorization, ADMIN);

    const dropping = await standIns(t, { grafanaDrops: [DASHBOARD] });
    assert.equal(causeMessage((await failure(() => supportStack(dropping.options).ensure())).cause), "Grafana dashboard moflux-bench was not provisioned (fetch failed)");
  });

  test("what a failing docker says about the stack is shown, and nothing is shown without docker", async (t) => {
    const failing = await standIns(t, { relay: [] }, { startSupportStack: false });
    process.env.STACK_DOCKER_FAILS = "compose";
    assert.equal((await failure(() => supportStack(failing.options).ensure())).message, [
      `${NOT_READY} Automatic stack startup was disabled with --no-stack-start.`,
      "docker compose ps:\ncompose ps output\n\nstand-in docker failure",
      "telemetry-relay logs:\nlog line of telemetry-relay\n\nstand-in docker failure",
      "grafana logs:\nlog line of grafana\n\nstand-in docker failure",
    ].join("\n\n"));

    const missing = await standIns(t, { relay: [] }, { startSupportStack: false });
    process.env.PATH = path.join(temp, "empty-path");
    assert.equal((await failure(() => supportStack(missing.options).ensure())).message, `${NOT_READY} Automatic stack startup was disabled with --no-stack-start.`);
  });

  test("a docker command that fails stops the start before any service is asked, with what docker printed", async (t) => {
    const { requests, options } = await standIns(t);
    process.env.STACK_DOCKER_FAILS = "info";
    assert.deepEqual(await failure(() => supportStack(options).ensure()), { message: "docker info failed:\nstand-in docker failure", cause: undefined });
    assert.deepEqual(logged(logs.docker), ["info"]);
    assert.deepEqual(requests, []);

    process.env.STACK_DOCKER_FAILS = "up";
    assert.equal((await failure(() => supportStack(options).ensure())).message, `docker ${UP} failed:\nstand-in docker failure`);
    assert.deepEqual(logged(logs.docker), ["info", "info", "compose version", UP]);
  });

  test("a missing docker command is named, with its cause", async (t) => {
    const { options } = await standIns(t);
    process.env.PATH = path.join(temp, "empty-path");
    const failed = await failure(() => supportStack(options).ensure());
    assert.equal(failed.message, "failed to execute docker: spawnSync docker ENOENT");
    assert.ok(failed.cause instanceof Error && "code" in failed.cause);
    assert.equal(failed.cause.code, "ENOENT");
  });

  test("annotate marks the Grafana timeline with the text, its tags after the harness's own, and the time", async (t) => {
    const { requests, options } = await standIns(t);
    const stack = supportStack(options);
    const from = Date.now();
    await stack.annotate("arm: baseline", ["baseline"]);
    await stack.annotate("replica killed (x)", ["x", "fault"]);
    await stack.annotate("bare");
    assert.deepEqual(asked(requests), thrice("grafana POST /api/annotations"));
    assert.deepEqual(requests.map((request) => [request.authorization, request.contentType]), thrice([ADMIN, "application/json"]));
    const marks = requests.map((request): { text: unknown; tags: unknown; time: number } => JSON.parse(request.body));
    assert.deepEqual(marks.map((mark) => [mark.text, mark.tags]), [
      ["arm: baseline", ["moflux-bench", "baseline"]],
      ["replica killed (x)", ["moflux-bench", "x", "fault"]],
      ["bare", ["moflux-bench"]],
    ]);
    assert.deepEqual(marks.map((mark) => Object.keys(mark)), thrice(["text", "tags", "time"]));
    assert.ok(marks.every((mark) => mark.time >= from && mark.time <= Date.now()));
    assert.deepEqual(logged(logs.docker), [], "marking the timeline does not start the stack");
  });

  test("annotate says nothing when Grafana is not there or refuses", async (t) => {
    const down = await standIns(t, {}, { grafana: `http://127.0.0.1:${await closedPort()}` });
    assert.deepEqual(await said(t, () => supportStack(down.options).annotate("into the void")), []);
    const refusing = await standIns(t, { grafana: [] });
    assert.deepEqual(await said(t, () => supportStack(refusing.options).annotate("refused")), []);
    assert.deepEqual(asked(refusing.requests), ["grafana POST /api/annotations"]);
  });
});

describe("flushRedis", () => {
  /** A Redis stand-in that answers every command with `reply`, and records what it was sent and when its client left. */
  async function redisStandIn(t: TestContext, reply: string) {
    const received: string[] = [];
    let hungUp = false;
    const server = createTcpServer((socket) => {
      socket.on("data", (chunk) => { received.push(chunk.toString("binary")); socket.write(reply); });
      socket.on("end", () => { hungUp = true; });
    });
    const port = await listening(t, server);
    const left = async () => { for (let waited = 0; !hungUp && waited < 100; waited += 1) await new Promise((resolve) => setTimeout(resolve, 10)); return hungUp; };
    return { port, received, left };
  }
  const HINT = "Redis was not reachable after the support stack started. Run `docker compose -f demo/compose.yaml ps` and inspect the Redis container logs.";

  test("deletes the three keys the Redis arm's replicas share, in one command, then hangs up", async (t) => {
    const redis = await redisStandIn(t, ":3\r\n");
    await flushRedis(new RedisClient({ port: redis.port }));
    assert.deepEqual(redis.received, [encodeCommand(["DEL", "bench:leases", "bench:tokens", "bench:inflight"])]);
    assert.equal(await redis.left(), true);
  });

  test("a Redis that refuses the command fails with what to check, the refusal as its cause, and still hangs up", async (t) => {
    const redis = await redisStandIn(t, "-ERR stand-in refusal\r\n");
    const failed = await failure(() => flushRedis(new RedisClient({ port: redis.port })));
    assert.equal(failed.message, HINT);
    assert.equal(causeMessage(failed.cause), "ERR stand-in refusal");
    assert.equal(await redis.left(), true);
  });

  test("a Redis that is not there fails the same way, with the connection's error as its cause", async () => {
    const port = await closedPort();
    const failed = await failure(() => flushRedis(new RedisClient({ port })));
    assert.equal(failed.message, HINT);
    assert.ok(failed.cause instanceof Error && "code" in failed.cause);
    assert.equal(failed.cause.code, "ECONNREFUSED");
  });
});
