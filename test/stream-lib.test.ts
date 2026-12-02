import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { readCompletionStream } from "../load/stream-lib.ts";
import { sse } from "./support.ts";

/** Reads a stream and records the hook calls alongside the outcome. */
async function read(body: AsyncIterable<Uint8Array> | null) {
  const frames: (number | null)[] = [];
  let firstContent = 0;
  const outcome = await readCompletionStream(body, {
    onFirstContent: () => { firstContent += 1; },
    onFrame: (tokens) => { frames.push(tokens); },
  });
  return { ...outcome, frames, firstContent };
}

const text = (body: string) => new Response(body).body;

/** A body delivered in the given pieces, to split frames mid-way. */
async function* pieces(...parts: string[]): AsyncGenerator<Uint8Array> {
  const encoder = new TextEncoder();
  for (const part of parts) yield encoder.encode(part);
}

const openAI = (content: string) => ({ choices: [{ delta: { content } }] });
const anthropic = (content: string) => ({ type: "content_block_delta", delta: { type: "text_delta", text: content } });

describe("readCompletionStream", () => {
  test("OpenAI: estimates tokens from text until a usage frame reports them", async () => {
    const result = await read(text(sse(openAI("hello "), openAI("world!"),
      { choices: [], usage: { completion_tokens: 7, prompt_tokens: 123 } }, "[DONE]")));
    assert.deepEqual(result.frames, [1.5, 3, 7]);
    assert.equal(result.firstContent, 1);
    assert.equal(result.outputTokens, 7);
    assert.equal(result.outputTokensReported, true);
    assert.equal(result.inputTokens, 123);
    assert.equal(result.streamError, null);
    assert.equal(result.sawDone, true);
    assert.equal(result.trailingStreamText, "");
  });

  test("OpenAI without usage keeps the character estimate", async () => {
    const result = await read(text(sse(openAI("12345678"), "[DONE]")));
    assert.equal(result.outputTokens, 2);
    assert.equal(result.outputTokensReported, false);
    assert.equal(result.inputTokens, null);
    assert.equal(result.sawDone, true);
  });

  test("Anthropic: text deltas count, and message_delta usage replaces the estimate", async () => {
    const result = await read(text(sse(anthropic("hello "), anthropic("world!"),
      { type: "message_delta", usage: { output_tokens: 5, input_tokens: 50 } }, { type: "message_stop" })));
    assert.deepEqual(result.frames, [1.5, 3, 5, 5]);
    assert.equal(result.outputTokens, 5);
    assert.equal(result.outputTokensReported, false, "only an OpenAI usage frame marks the count as reported");
    assert.equal(result.inputTokens, 50);
    assert.equal(result.sawDone, false);
  });

  test("Anthropic usage outside a message_delta frame does not set output tokens", async () => {
    const result = await read(text(sse(anthropic("abcd"), { type: "message_start", usage: { output_tokens: 99, input_tokens: 8 } })));
    assert.equal(result.outputTokens, 1);
    assert.equal(result.inputTokens, 8);
  });

  test("ignores comments, unparseable data and frames without text", async () => {
    const result = await read(text(`: keep-alive\n\n${sse("not-json", openAI(""), { choices: [{ delta: {} }] }, openAI("abcd"), "[DONE]")}`));
    assert.deepEqual(result.frames, [0, 0, 1]);
    assert.equal(result.firstContent, 1);
    assert.equal(result.outputTokens, 1);
  });

  test("an error frame ends the read and is returned as it was sent", async () => {
    const result = await read(text(sse(openAI("partial "), { error: { type: "overloaded", message: "busy" } }, openAI("never read"), "[DONE]")));
    assert.deepEqual(result.streamError, { type: "overloaded", message: "busy" });
    assert.deepEqual(result.frames, [2]);
    assert.equal(result.sawDone, false);
  });

  test("a stream that ends without [DONE] returns its unterminated tail", async () => {
    const result = await read(text(`${sse(openAI("abcd"))}data: {"choices":[{"delta":{"content":"cut`));
    assert.equal(result.sawDone, false);
    assert.equal(result.outputTokens, 1);
    assert.equal(result.trailingStreamText, 'data: {"choices":[{"delta":{"content":"cut');
  });

  test("frames split across chunks, and CRLF boundaries, are reassembled", async () => {
    const whole = `data: ${JSON.stringify(openAI("abcd"))}\r\n\r\nevent: usage\r\ndata: ${JSON.stringify({ usage: { completion_tokens: 3 } })}\r\n\r\ndata: [DONE]\r\n\r\n`;
    const result = await read(pieces(whole.slice(0, 17), whole.slice(17, 60), whole.slice(60, 61), whole.slice(61)));
    assert.deepEqual(result.frames, [1, 3]);
    assert.equal(result.outputTokens, 3);
    assert.equal(result.sawDone, true);
  });

  test("a multi-byte character split across chunks is decoded once", async () => {
    const bytes = new TextEncoder().encode(sse(openAI("héé"), "[DONE]"));
    const cut = bytes.indexOf(0xc3) + 1;
    async function* halves(): AsyncGenerator<Uint8Array> {
      yield bytes.slice(0, cut);
      yield bytes.slice(cut);
    }
    const result = await read(halves());
    assert.equal(result.outputTokens, 0.75);
    assert.equal(result.sawDone, true);
  });

  test("a null usage count is kept as null, and later text counts from zero", async () => {
    const reported = await read(text(sse(openAI("abcd"), { usage: { completion_tokens: null } }, "[DONE]")));
    assert.equal(reported.outputTokens, null);
    assert.equal(reported.outputTokensReported, true);
    assert.deepEqual(reported.frames, [1, null]);
    const resumed = await read(text(sse({ usage: { completion_tokens: null } }, openAI("abcdefgh"), "[DONE]")));
    assert.equal(resumed.outputTokens, 2);
  });

  test("a usage count that is not a number is converted, and input tokens need a real number", async () => {
    const result = await read(text(sse({ usage: { completion_tokens: "7", prompt_tokens: "9" } }, "[DONE]")));
    assert.equal(result.outputTokens, 7);
    assert.equal(result.inputTokens, null);
    const anthropicResult = await read(text(sse({ type: "message_delta", usage: { output_tokens: "many", input_tokens: Number.NaN } })));
    assert.ok(Number.isNaN(anthropicResult.outputTokens));
    assert.equal(anthropicResult.inputTokens, null);
  });

  test("a response without a body reads as an empty stream", async () => {
    const result = await read(null);
    assert.deepEqual(result, {
      outputTokens: 0, outputTokensReported: false, inputTokens: null, streamError: null, sawDone: false,
      trailingStreamText: "", frames: [], firstContent: 0,
    });
  });

  test("a body that fails mid-stream rejects", async () => {
    async function* torn(): AsyncGenerator<Uint8Array> {
      yield new TextEncoder().encode(sse(openAI("abcd")));
      throw new Error("socket closed");
    }
    const frames: (number | null)[] = [];
    await assert.rejects(
      readCompletionStream(torn(), { onFirstContent: () => {}, onFrame: (tokens) => { frames.push(tokens); } }),
      /socket closed/,
    );
    assert.deepEqual(frames, [1], "frames read before the failure were still reported");
  });
});
