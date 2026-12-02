/** Reads a provider's server-sent event stream to its end. */
import { dig } from "./json-lib.ts";

/** What a completion stream delivered. */
export interface StreamOutcome {
  /**
   * Output tokens: the server's usage count when it sent one, else a
   * character estimate. Null only when the server reported null.
   */
  outputTokens: number | null;
  /** True when an OpenAI-style usage frame supplied the count. */
  outputTokensReported: boolean;
  /** Prompt tokens, only ever from a usage frame. */
  inputTokens: number | null;
  /** The `error` value of the frame that ended the stream, or null. */
  streamError: unknown;
  /** True once `data: [DONE]` arrived. */
  sawDone: boolean;
  /** Bytes after the last complete frame. */
  trailingStreamText: string;
}

export interface StreamHooks {
  /** Called once, when the first non-empty text arrives. */
  onFirstContent: () => void;
  /** Called after every parsed frame with the running output-token count. */
  onFrame: (outputTokens: number | null) => void;
}

const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

/**
 * A usage count as arithmetic would treat it. Providers send a number. Null
 * is kept, because it is written to an attempt sample as null. Anything else
 * is converted the way the comparisons downstream would convert it.
 */
function tokenCount(value: unknown): number | null {
  if (value === null || typeof value === "number") return value;
  return Number(value);
}

/**
 * Drains an OpenAI or Anthropic stream, counting output as it arrives. A
 * frame that carries an `error` ends the read. A body that fails mid-stream
 * rejects, which the caller treats as a retryable transport failure.
 */
export async function readCompletionStream(
  body: AsyncIterable<Uint8Array> | null,
  { onFirstContent, onFrame }: StreamHooks,
): Promise<StreamOutcome> {
  let sawContent = false;
  let outputTokensReported = false;
  let outputTokens: number | null = 0;
  let inputTokens: number | null = null;
  let streamError: unknown = null;
  let sawDone = false;
  let trailingStreamText = "";
  if (body) {
    const decoder = new TextDecoder();
    let buffer = "";
    streamChunks:
    for await (const chunk of body) {
      buffer += decoder.decode(chunk, { stream: true });
      let boundary;
      while ((boundary = /\r?\n\r?\n/u.exec(buffer)) !== null) {
        const frame = buffer.slice(0, boundary.index);
        buffer = buffer.slice(boundary.index + boundary[0].length);
        const dataLine = frame.split(/\r?\n/).find((line) => line.startsWith("data:"));
        if (!dataLine) continue;
        const raw = dataLine.slice(5).trim();
        if (raw === "[DONE]") {
          sawDone = true;
          continue;
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(raw);
        } catch {
          continue;
        }
        const frameError = dig(parsed, "error");
        if (frameError) {
          streamError = frameError;
          break streamChunks;
        }
        const openAIContent = dig(parsed, "choices", "0", "delta", "content");
        const anthropicContent =
          dig(parsed, "type") === "content_block_delta" && dig(parsed, "delta", "type") === "text_delta"
            ? dig(parsed, "delta", "text")
            : undefined;
        const content = typeof openAIContent === "string"
          ? openAIContent
          : anthropicContent;
        if (typeof content === "string" && content.length > 0) {
          if (!sawContent) {
            sawContent = true;
            onFirstContent();
          }
          outputTokens = (outputTokens ?? 0) + content.length / 4;
        }
        const completionTokens = dig(parsed, "usage", "completion_tokens");
        const anthropicOutputTokens = dig(parsed, "usage", "output_tokens");
        if (completionTokens !== undefined) {
          outputTokens = tokenCount(completionTokens);
          outputTokensReported = true;
        } else if (
          dig(parsed, "type") === "message_delta" &&
          anthropicOutputTokens !== undefined
        ) {
          outputTokens = tokenCount(anthropicOutputTokens);
        }
        const promptTokens = dig(parsed, "usage", "prompt_tokens");
        const anthropicInputTokens = dig(parsed, "usage", "input_tokens");
        if (finite(promptTokens)) {
          inputTokens = promptTokens;
        } else if (finite(anthropicInputTokens)) {
          inputTokens = anthropicInputTokens;
        }
        onFrame(outputTokens);
      }
    }
    trailingStreamText = buffer + decoder.decode();
  }
  return { outputTokens, outputTokensReported, inputTokens, streamError, sawDone, trailingStreamText };
}
