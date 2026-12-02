/**
 * Request-keyed deterministic sampling. Every draw is a hash of the seed, the
 * request's key and a salt, so the same request replays the same way no matter
 * when it arrives or what arrived before it.
 */
import { createHash } from "node:crypto";
import { dig } from "../load/json-lib.ts";
import type { SimConfig } from "../types/sim.ts";

/** A uniform draw in [0, 1) for one request and purpose. */
export function uniform(seed: number, key: string, salt: string): number {
  const digest = createHash("sha256").update(`${seed}:${key}:${salt}`).digest();
  return digest.readUInt32BE(0) / 4294967296;
}

/** Box-Muller standard normal keyed by the immutable request trace. */
export function normal(seed: number, key: string, salt: string): number {
  const u = Math.max(Number.EPSILON, uniform(seed, key, `${salt}:u`));
  const v = Math.max(Number.EPSILON, uniform(seed, key, `${salt}:v`));
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

/** The request's sampled output length: lognormal, at least 1, at most `cap`. */
export function sampleOutputTokens(
  config: Pick<SimConfig, "seed" | "outputMu" | "outputSigma">,
  cap: number,
  key: string,
): number {
  const drawn = Math.max(
    1,
    Math.round(Math.exp(config.outputMu + config.outputSigma * normal(config.seed, key, "output"))),
  );
  return Math.min(drawn, cap);
}

/** Characters of text in a message's content, in any of the three API shapes. */
export function textLength(content: unknown): number {
  if (typeof content === "string") return content.length;
  if (!Array.isArray(content)) return 0;
  let n = 0;
  for (const block of content) {
    const type = dig(block, "type");
    const text = dig(block, "text");
    const nested = dig(block, "content");
    if ((type === "text" || type === "input_text") && typeof text === "string") {
      n += text.length;
    } else if (typeof nested === "string") {
      n += nested.length;
    } else if (Array.isArray(nested)) {
      n += textLength(nested);
    }
  }
  return n;
}

/**
 * True input token count. Uses a ratio distinct from any estimator's assumed
 * ratio, plus jitter, so input estimation error is non-zero and measurable.
 * A body that is not an object, or whose messages are not a list, counts as
 * having no text.
 */
export function trueInputTokens(
  config: Pick<SimConfig, "seed" | "inputCharRatio" | "inputJitter">,
  body: unknown,
  key: string,
): number {
  let chars = 0;
  const messages = dig(body, "messages");
  for (const m of Array.isArray(messages) ? messages : []) chars += textLength(dig(m, "content"));
  for (const field of ["system", "instructions", "input"]) {
    const value = dig(body, field);
    if (value !== undefined) chars += textLength(value);
  }
  const base = chars / config.inputCharRatio;
  const jitter = 1 + config.inputJitter * (2 * uniform(config.seed, key, "input-jitter") - 1);
  return Math.max(1, Math.round(base * jitter));
}

const FILLER = "lorem ipsum dolor sit amet consectetur adipiscing elit sed do ";

/** Filler text four characters long per token. */
export function fillerFor(tokens: number): string {
  const chars = Math.max(1, tokens * 4);
  let s = "";
  while (s.length < chars) s += FILLER;
  return s.slice(0, chars);
}
