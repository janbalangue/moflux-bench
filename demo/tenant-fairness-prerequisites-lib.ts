/**
 * tenant-fairness-prerequisites-lib.ts — what the tenant-fairness runner checks
 * before it starts anything: Docker, Compose, OpenSSL and the two licensed
 * images its env file names, each built from a local source tree or pulled
 * when it is missing.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { LATCHFLO_VERSION, TYR_VERSION, imageMatchesVersion } from "./env-lib.ts";

/** An env file's values by key. A key the file does not set is undefined. */
export type TenantEnv = Readonly<Record<string, string | undefined>>;

/** Reads an env file: one `KEY=value` a line, without comments and blank lines, and without one pair of quotes around a value. */
export function parseEnv(file: string) {
  const values: Record<string, string> = {};
  for (const raw of readFileSync(file, "utf8").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const index = line.indexOf("=");
    if (index < 1) continue;
    values[line.slice(0, index).trim()] = line.slice(index + 1).trim().replace(/^(["'])(.*)\1$/, "$2");
  }
  return values;
}

/** The runner's checks, run from `root` on the images `envFile` names. */
export function tenantPrerequisites({ root, envFile }: {
  /** The directory commands are run from, and beside which a source tree is looked for. */
  root: string;
  /** The env file, named in a message when it lacks an image. */
  envFile: string;
}) {
  function command(cmd: string, argv: string[], { allowFailure = false, quiet = false } = {}) {
    const result = spawnSync(cmd, argv, {
      cwd: root,
      encoding: "utf8",
      stdio: quiet ? "pipe" : "inherit",
    });
    if (result.error) throw result.error;
    if (!allowFailure && result.status !== 0) {
      throw new Error(
        `${cmd} ${argv.join(" ")} failed with exit code ${result.status}` +
          (quiet ? `: ${result.stderr || result.stdout || "<no output>"}` : ""),
      );
    }
    return result;
  }

  function sourceVersion(sourceDir: string): unknown {
    try { return JSON.parse(readFileSync(path.join(sourceDir, "package.json"), "utf8")).version; }
    catch { return null; }
  }

  function discoverLocalSource(repoName: string, expectedVersion: string, explicit = "") {
    if (explicit) {
      const candidate = path.resolve(root, explicit);
      if (!existsSync(path.join(candidate, "Dockerfile"))) {
        throw new Error(`${repoName} source ${candidate} does not contain a Dockerfile`);
      }
      const actualVersion = sourceVersion(candidate);
      if (actualVersion !== expectedVersion) {
        throw new Error(
          `${repoName} source ${candidate} must be version ${expectedVersion}; got ${actualVersion ?? "unknown"}`,
        );
      }
      return candidate;
    }
    const parent = path.resolve(root, "..");
    const candidates = [path.join(parent, repoName)];
    try {
      for (const entry of readdirSync(parent, { withFileTypes: true })) {
        if (entry.isDirectory() && entry.name.startsWith(`${repoName}-`)) {
          candidates.push(path.join(parent, entry.name));
        }
      }
    } catch { /* packaged parent may be unreadable */ }
    const matches = [...new Set(candidates)].filter((candidate) =>
      existsSync(path.join(candidate, "Dockerfile")) && sourceVersion(candidate) === expectedVersion,
    );
    return matches.length === 1 ? matches[0] : null;
  }

  function validateImages(env: TenantEnv) {
    const expected = [
      ["MOFLUX_TYR_IMAGE", "MOFLUX_TYR_SOURCE_DIR", "tyr-admission-controller", TYR_VERSION],
      ["MOFLUX_LATCHFLO_IMAGE", "MOFLUX_LATCHFLO_SOURCE_DIR", "latchflo-control-plane", LATCHFLO_VERSION],
    ];
    for (const [imageKey, sourceKey, repoName, version] of expected) {
      const image = env[imageKey];
      if (!image) throw new Error(`${imageKey} is missing from ${envFile}`);
      if (env.MOFLUX_ALLOW_UNPINNED_IMAGES !== "true" && !imageMatchesVersion(image, version)) {
        throw new Error(`${imageKey} must reference ${version}; got ${image}`);
      }
      if (command("docker", ["image", "inspect", image], { allowFailure: true, quiet: true }).status === 0) continue;
      const source = discoverLocalSource(repoName, version, env[sourceKey] ?? "");
      if (source) {
        command("docker", ["build", "-t", image, source]);
        continue;
      }
      const pull = command("docker", ["pull", image], { allowFailure: true, quiet: true });
      if (pull.status !== 0) {
        throw new Error(
          `${image} is unavailable; place ${repoName} ${version} beside the benchmark, ` +
            `set ${sourceKey}, or make the licensed image available`,
        );
      }
    }
  }

  function validatePrerequisites(env: TenantEnv) {
    command("docker", ["--version"], { quiet: true });
    command("docker", ["compose", "version"], { quiet: true });
    command("docker", ["info"], { quiet: true });
    command("openssl", ["version"], { quiet: true });
    validateImages(env);
  }

  return { command, discoverLocalSource, validateImages, validatePrerequisites };
}
