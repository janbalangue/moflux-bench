import { dig, isRecord } from "../load/json-lib.ts";

export const OPENAI_API_CHAT_COMPLETIONS = "chat-completions";
export const OPENAI_API_RESPONSES = "responses";

/** Which OpenAI endpoint a run speaks. */
export type OpenAIApi = typeof OPENAI_API_RESPONSES | typeof OPENAI_API_CHAT_COMPLETIONS;

export const OPENAI_API_VALUES: readonly OpenAIApi[] = Object.freeze([
  OPENAI_API_RESPONSES,
  OPENAI_API_CHAT_COMPLETIONS,
]);

/** Resolves an `--openai-api` value, with its accepted spellings, to an endpoint. */
export function normalizeOpenAIApi(value: unknown, fallback: unknown = OPENAI_API_RESPONSES): OpenAIApi {
  const normalized = String(value ?? fallback).trim().toLowerCase();
  if (normalized === "responses" || normalized === "response") return OPENAI_API_RESPONSES;
  if (
    normalized === "chat-completions" ||
    normalized === "chat_completions" ||
    normalized === "chat" ||
    normalized === "completions"
  ) {
    return OPENAI_API_CHAT_COMPLETIONS;
  }
  throw new Error(
    `--openai-api must be one of: ${OPENAI_API_VALUES.join(", ")}`,
  );
}

export function openAIPath(api: unknown): string {
  return normalizeOpenAIApi(api) === OPENAI_API_RESPONSES
    ? "/v1/responses"
    : "/v1/chat/completions";
}

/** A Responses API request for one streamed completion. */
export interface ResponsesRequestBody {
  model: string;
  input: string;
  stream: boolean;
  max_output_tokens: number;
  reasoning: { effort: string };
}

/** A Chat Completions request for the same completion. */
export interface ChatCompletionsRequestBody {
  model: string;
  messages: { role: string; content: string }[];
  stream: boolean;
  stream_options?: { include_usage: boolean };
  max_completion_tokens: number;
  reasoning_effort: string;
}

export function buildOpenAIRequestBody({
  api,
  model,
  prompt,
  maxOutputTokens,
  stream = true,
}: {
  api: unknown;
  model: string;
  prompt: string;
  maxOutputTokens: number;
  stream?: boolean;
}): ResponsesRequestBody | ChatCompletionsRequestBody {
  if (normalizeOpenAIApi(api) === OPENAI_API_RESPONSES) {
    return {
      model,
      input: prompt,
      stream,
      max_output_tokens: maxOutputTokens,
      reasoning: { effort: "none" },
    };
  }

  return {
    model,
    messages: [{ role: "user", content: prompt }],
    stream,
    ...(stream ? { stream_options: { include_usage: true } } : {}),
    max_completion_tokens: maxOutputTokens,
    reasoning_effort: "none",
  };
}

/** Token counts as either API reports them. */
export interface StreamUsage {
  input: number;
  output: number;
}

/** What one stream event contributed: output text, and usage once it is reported. */
export interface StreamObservation {
  text: string;
  usage: StreamUsage | null;
}

function usageFromResponsesEvent(parsed: unknown): StreamUsage | null {
  const usage = dig(parsed, "response", "usage") ?? dig(parsed, "usage");
  if (!isRecord(usage)) return null;
  const input = Number(usage.input_tokens);
  const output = Number(usage.output_tokens);
  if (!Number.isFinite(input) || !Number.isFinite(output)) return null;
  return { input, output };
}

/** Reads one parsed stream event. An event of any other shape contributes nothing. */
export function observeOpenAIStreamEvent(parsed: unknown, api: unknown): StreamObservation {
  if (normalizeOpenAIApi(api) === OPENAI_API_RESPONSES) {
    const delta = dig(parsed, "delta");
    return {
      text: dig(parsed, "type") === "response.output_text.delta" && typeof delta === "string"
        ? delta
        : "",
      usage: usageFromResponsesEvent(parsed),
    };
  }

  const content = dig(parsed, "choices", "0", "delta", "content");
  const promptTokens = Number(dig(parsed, "usage", "prompt_tokens"));
  const completionTokens = Number(dig(parsed, "usage", "completion_tokens"));
  return {
    text: typeof content === "string" ? content : "",
    usage:
      Number.isFinite(promptTokens) && Number.isFinite(completionTokens)
        ? { input: promptTokens, output: completionTokens }
        : null,
  };
}
