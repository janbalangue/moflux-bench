import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { dig } from "../load/json-lib.ts";

/** Reads `KEY=value` lines. A missing file is an empty environment. */
export function parseEnvFile(file: string): Record<string, string> {
  if (!existsSync(file)) return {};
  const out: Record<string, string> = {};
  for (const rawLine of readFileSync(file, "utf8").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const equals = line.indexOf("=");
    if (equals <= 0) continue;
    const key = line.slice(0, equals).trim();
    let value = line.slice(equals + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    out[key] = value;
  }
  return out;
}

/** How a command is run. */
export interface RunOptions {
  cwd?: string;
  /** Share this process's stdio instead of capturing the command's output. */
  inherit?: boolean;
  /** Return a non-zero exit instead of throwing. */
  allowFailure?: boolean;
  env?: NodeJS.ProcessEnv;
}

function run(
  command: string,
  args: readonly string[],
  { cwd, inherit = false, allowFailure = false, env = process.env }: RunOptions = {},
): SpawnSyncReturns<string> {
  const result = spawnSync(command, args, {
    cwd,
    env,
    encoding: "utf8",
    stdio: inherit ? "inherit" : ["ignore", "pipe", "pipe"],
  });
  if (result.error) throw result.error;
  if (!allowFailure && result.status !== 0) {
    const detail = [result.stderr, result.stdout].filter(Boolean).join("\n").trim();
    throw new Error(`${command} ${args.join(" ")} failed${detail ? `: ${detail}` : ""}`);
  }
  return result;
}

export function assertDockerAvailable(): void {
  let result: SpawnSyncReturns<string>;
  try {
    result = run("docker", ["info"], { allowFailure: true });
  } catch (error) {
    throw new Error("Docker is required for this demo; the docker command is missing or unavailable.", { cause: error });
  }
  if (result.status !== 0) {
    throw new Error("Docker is required for this demo and the Docker daemon is not available.");
  }
}

function packageVersion(dir: string): unknown {
  try {
    return dig(JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8")), "version");
  } catch {
    return undefined;
  }
}

/** Where a runtime's source may be found, and the version it must be. */
export interface LocalSourceQuery {
  root: string;
  /** The environment variable that names a source directory. */
  envKey: string;
  /** The directory name to try beside this repository. */
  repoName: string;
  version: string;
  /** Overrides the environment variable. */
  sourceDir?: string;
}

/** The first candidate directory with a Dockerfile and the wanted package version. */
export function discoverLocalSource({ root, envKey, repoName, version, sourceDir }: LocalSourceQuery): string | undefined {
  const candidates: string[] = [];
  const configured = sourceDir ?? process.env[envKey];
  if (configured) candidates.push(path.isAbsolute(configured) ? configured : path.resolve(root, configured));
  candidates.push(path.resolve(root, "..", repoName));
  for (const candidate of candidates) {
    if (existsSync(path.join(candidate, "Dockerfile")) && packageVersion(candidate) === version) return candidate;
  }
  return undefined;
}

/** Builds `image` from local source when Docker does not already have it. */
export function ensureRuntimeImage({ root, image, envKey, repoName, version, label, sourceDir }: LocalSourceQuery & {
  image: string | undefined;
  /** The runtime's name in messages. */
  label: string;
}): void {
  if (!image) throw new Error(`${label} image is not configured`);
  if (run("docker", ["image", "inspect", image], { allowFailure: true }).status === 0) return;
  const source = discoverLocalSource({ root, envKey, repoName, version, sourceDir });
  if (!source) {
    throw new Error(
      `${label} image ${image} is unavailable. Build/pull it first, place ${repoName} ${version} beside moflux-bench, ` +
      `or set ${envKey} to that source directory.`,
    );
  }
  console.log(`Building ${label} ${version} from ${source}`);
  run("docker", ["build", "-t", image, source], { inherit: true });
  if (run("docker", ["image", "inspect", image], { allowFailure: true }).status !== 0) {
    throw new Error(`Docker build completed but ${image} is still unavailable`);
  }
}

export function composeCommand({ project, envFile, composeFile, args, cwd, env = process.env, inherit = false, allowFailure = false }: RunOptions & {
  project: string;
  envFile: string;
  composeFile: string;
  /** The compose subcommand and its arguments. */
  args: readonly string[];
}): SpawnSyncReturns<string> {
  return run(
    "docker",
    ["compose", "-p", project, "--env-file", envFile, "-f", composeFile, ...args],
    { cwd, env, inherit, allowFailure },
  );
}
