export interface ToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

export interface WireMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  reasoning_content?: string;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
}

// 非流式返回：整个 JSON 一次给你
export interface NonStreamResponse {
  choices: Array<{
    message: WireMessage;
    finish_reason: string | null;
  }>;
}

// 流式下 tool_calls 是分片到达的，拼装前长这样
export interface ToolCallDelta {
  index: number;
  id?: string;
  type?: string;
  function?: {
    name?: string;
    arguments?: string;
  };
}

// 流式返回：一片一片来，只有 delta（增量）
export interface StreamChunk {
  choices: Array<{
    delta?: {
      content?: string;
      reasoning_content?: string;
      tool_calls?: ToolCallDelta[];
    };
    finish_reason?: string | null;
  }>;
  usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number } | null;
}