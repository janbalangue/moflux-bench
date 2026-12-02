/**
 * support-stack-lib.ts — the services the public walkthrough runs against:
 * the telemetry relay, Prometheus, Grafana and Redis.
 *
 * Starts them with Docker Compose, waits until each one answers, opens the
 * Grafana dashboard, marks the Grafana timeline, and clears the state the
 * Redis arm's replicas share.
 */
import { spawnSync } from "node:child_process";
import { RedisClient } from "../arms/redis-client.ts";
import { dig } from "../load/json-lib.ts";

const GRAFANA_DASHBOARD_UID = "moflux-bench";
const GRAFANA_DASHBOARD_PATH = `/d/${GRAFANA_DASHBOARD_UID}/moflux-benchmark-harness?orgId=1&refresh=5s`;

const YELLOW = "\u001b[33m";
const GREEN = "\u001b[32m";
const OFF = "\u001b[0m";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Where the stack is, and what the walkthrough was told to do about it. */
export interface SupportStackOptions {
  /** The repository root, which docker and the browser are run from. */
  root: string;
  /** The Compose file that defines the stack. */
  composeFile: string;
  telemetryRelayUrl: string;
  prometheusUrl: string;
  grafana: string;
  /** Grafana's basic-auth credentials, as user:password. */
  grafanaAuth: string;
  /** Whether to open the dashboard once the stack is ready. */
  openGrafana: boolean;
  /** Whether to start the stack. False when it is managed outside the walkthrough. */
  startSupportStack: boolean;
  /** How long each service is given to answer. */
  supportStackTimeoutMs: number;
  /** A command to open the dashboard with, in place of the platform's own. */
  browser?: string;
}

export async function waitForUrl(url: string, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  let lastStatus: number | null = null;
  let lastError: unknown = null;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(1000) });
      lastStatus = res.status;
      if (res.ok) return true;
    } catch (error) {
      lastError = error;
    }
    await sleep(200);
  }
  const detail = lastStatus != null
    ? `last HTTP status ${lastStatus}`
    : dig(lastError, "message") ?? "connection failed";
  throw new Error(`${url} never became healthy (${detail})`);
}

export async function waitForHealth(url: string, timeoutMs = 10000) {
  return waitForUrl(`${url}/healthz`, timeoutMs);
}

/** The basic-auth header for `user:password` credentials. */
export function grafanaAuthHeader(auth: string) {
  return `Basic ${Buffer.from(auth).toString("base64")}`;
}

/** Where the walkthrough's dashboard is on the Grafana at `grafana`. */
export function grafanaDashboardUrl(grafana: string) {
  return new URL(GRAFANA_DASHBOARD_PATH, `${grafana}/`).toString();
}

/** The command that opens `url`: the override when there is one, else the platform's own opener. */
export function browserCommand(url: string, override: string | undefined, platform: NodeJS.Platform = process.platform) {
  if (override) return { command: override, argv: [url] };
  if (platform === "darwin") return { command: "open", argv: [url] };
  if (platform === "win32") return { command: "cmd", argv: ["/c", "start", "", `"${url}"`] };
  return { command: "xdg-open", argv: [url] };
}

/**
 * The walkthrough's support stack. `ensure` brings it up and opens the
 * dashboard once; a later call returns at once.
 */
export function supportStack(stack: SupportStackOptions) {
  async function waitForGrafanaDashboard(timeoutMs = 10000) {
    const url = `${stack.grafana}/api/dashboards/uid/${GRAFANA_DASHBOARD_UID}`;
    const deadline = Date.now() + timeoutMs;
    let lastStatus: number | null = null;
    let lastError: unknown = null;
    while (Date.now() < deadline) {
      try {
        const res = await fetch(url, {
          headers: { authorization: grafanaAuthHeader(stack.grafanaAuth) },
          signal: AbortSignal.timeout(1000),
        });
        lastStatus = res.status;
        if (res.ok) return true;
      } catch (error) {
        lastError = error;
      }
      await sleep(200);
    }
    const detail = lastStatus != null
      ? `last HTTP status ${lastStatus}`
      : dig(lastError, "message") ?? "connection failed";
    throw new Error(`Grafana dashboard ${GRAFANA_DASHBOARD_UID} was not provisioned (${detail})`);
  }

  function openGrafanaDashboard() {
    if (!stack.openGrafana) return;

    const url = grafanaDashboardUrl(stack.grafana);
    const { command, argv } = browserCommand(url, stack.browser?.trim());

    const result = spawnSync(command, argv, {
      cwd: stack.root,
      encoding: "utf8",
      stdio: ["ignore", "ignore", "pipe"],
    });
    if (result.error || result.status !== 0) {
      const detail = result.error?.message ?? result.stderr?.trim() ?? `exit ${result.status}`;
      console.warn(`${YELLOW}   ! Could not open Grafana automatically (${detail})${OFF}`);
      console.warn(`${YELLOW}     Open ${url}${OFF}`);
      return;
    }
    console.log(`${GREEN}   ✓ Opened Grafana dashboard: ${url}${OFF}`);
  }

  function runDocker(args: string[], { allowFailure = false } = {}) {
    const result = spawnSync("docker", args, {
      cwd: stack.root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (result.error && !allowFailure) {
      throw new Error(`failed to execute docker: ${result.error.message}`, { cause: result.error });
    }
    if (result.status !== 0 && !allowFailure) {
      const output = [result.stdout, result.stderr].filter(Boolean).join("\n").trim();
      throw new Error(`docker ${args.join(" ")} failed${output ? `:\n${output}` : ""}`);
    }
    return result;
  }

  function compose(args: string[], options = {}) {
    return runDocker(["compose", "-f", stack.composeFile, ...args], options);
  }

  function supportStackDiagnostics() {
    const sections: string[] = [];
    const commands: [string, string[]][] = [
      ["docker compose ps", ["ps"]],
      ["telemetry-relay logs", ["logs", "--no-color", "--tail=100", "telemetry-relay"]],
      ["grafana logs", ["logs", "--no-color", "--tail=100", "grafana"]],
    ];
    for (const [title, args] of commands) {
      const result = compose(args, { allowFailure: true });
      const output = [result.stdout, result.stderr].filter(Boolean).join("\n").trim();
      if (output) sections.push(`${title}:\n${output}`);
    }
    return sections.join("\n\n");
  }

  let supportStackReady = false;
  async function ensure() {
    if (supportStackReady) return;

    if (stack.startSupportStack) {
      runDocker(["info"]);
      runDocker(["compose", "version"]);
      compose([
        "up",
        "-d",
        "--force-recreate",
        "telemetry-relay",
        "prometheus",
        "grafana",
        "redis",
      ]);
    }

    try {
      await waitForUrl(`${stack.telemetryRelayUrl}/healthz`, stack.supportStackTimeoutMs);
      await waitForUrl(`${stack.prometheusUrl}/-/ready`, stack.supportStackTimeoutMs);
      await waitForUrl(`${stack.grafana}/api/health`, stack.supportStackTimeoutMs);
      await waitForGrafanaDashboard(stack.supportStackTimeoutMs);
    } catch (error) {
      const diagnostics = supportStackDiagnostics();
      const hint = stack.startSupportStack
        ? "The demo attempted to start the support stack automatically."
        : "Automatic stack startup was disabled with --no-stack-start.";
      throw new Error(
        `The public demo support stack did not become ready. ${hint}` +
          `${diagnostics ? `\n\n${diagnostics}` : ""}`,
        { cause: error },
      );
    }

    supportStackReady = true;
    console.log(`${GREEN}   ✓ Telemetry relay, Prometheus, Grafana, and Redis are ready${OFF}`);
    openGrafanaDashboard();
  }

  /**
   * Drops a marker on the Grafana timeline so the recording lines phases up with
   * the graphs. Best-effort: the demo runs fine without Grafana.
   */
  async function annotate(text: string, tags: string[] = []) {
    try {
      await fetch(`${stack.grafana}/api/annotations`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: grafanaAuthHeader(stack.grafanaAuth),
        },
        body: JSON.stringify({ text, tags: ["moflux-bench", ...tags], time: Date.now() }),
        signal: AbortSignal.timeout(1500),
      });
    } catch {
      /* Grafana not running; the terminal narration still stands alone. */
    }
  }

  return { ensure, annotate };
}

/** Clears the state the Redis arm's replicas share, so an arm starts from an empty budget. */
export async function flushRedis(redis = new RedisClient()) {
  try {
    await redis.connect();
    await redis.command("DEL", "bench:leases", "bench:tokens", "bench:inflight");
  } catch (error) {
    throw new Error(
      "Redis was not reachable after the support stack started. Run `docker compose -f demo/compose.yaml ps` and inspect the Redis container logs.",
      { cause: error },
    );
  } finally {
    redis.close();
  }
}
