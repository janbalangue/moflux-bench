/** The provider simulator's command line. */
import type { SimConfig } from "../types/sim.ts";

/** Reads `--name=value` pairs. A bare `--name` is the string "true". */
export function parseArgs(argv: readonly string[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const arg of argv) {
    const m = /^--([^=]+)=(.*)$/.exec(arg);
    if (m) out.set(m[1], m[2]);
    else if (arg.startsWith("--")) out.set(arg.slice(2), "true");
  }
  return out;
}

/**
 * The configuration for a set of parsed arguments. Every option is a number,
 * and one that is not finite is an error.
 */
export function simConfig(args: ReadonlyMap<string, string>): Readonly<SimConfig> {
  function num(name: string, fallback: number): number {
    const raw = args.get(name);
    if (raw === undefined) return fallback;
    const v = Number(raw);
    if (!Number.isFinite(v)) throw new Error(`--${name} must be a finite number`);
    return v;
  }

  return Object.freeze({
    port: num("port", 9000),
    // capacity envelope
    envelope: num("envelope", 40), // max requests in prefill+decode
    queue: num("queue", 20), // waiters before 429
    // USL curve
    sigma: num("sigma", 0.35),
    kappa: num("kappa", 0),
    r1: num("r1", 90), // decode tokens/sec for a single stream
    prefillR1: num("prefill-r1", 4000), // prefill tokens/sec for a single stream
    // truth vs estimate
    inputCharRatio: num("input-char-ratio", 3.6), // sim's true chars/token
    inputJitter: num("input-jitter", 0.04), // +/- fraction on true input
    // output length distribution (lognormal, capped by request max_tokens)
    outputMu: num("output-mu", 5.3), // ln-space mean  -> median ~200 tok
    outputSigma: num("output-sigma", 0.9), // ln-space sd -> heavy right tail
    // faults
    failRate: num("fail-rate", 0),
    stallRate: num("stall-rate", 0),
    stallMs: num("stall-ms", 30000),
    ttftBaseMs: num("ttft-base-ms", 40),
    tickMs: num("tick-ms", 20),
    seed: num("seed", 1),
  });
}
