import { CFG } from "./config.ts";
import { parseSse } from "./sse.ts";
import type { ToolSchema } from "./tools.ts";
import type { StreamChunk, NonStreamResponse, WireMessage } from "./types.ts";

export async function chat(messages: WireMessage[], signal?: AbortSignal): Promise<string> {
  const res = await fetch(`${CFG.baseUrl}/chat/completions`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${CFG.apiKey}`,
    },
    body: JSON.stringify({ model: CFG.model, messages, stream: false }),
    signal: signal ?? null,
  });

  if (!res.ok) throw new Error(`HTTP ${res.status}: ${await res.text()}`);

  const data = (await res.json()) as NonStreamResponse;
  return data.choices[0]?.message.content ?? "";
}

export async function* streamChat(
  messages: WireMessage[],
  signal?: AbortSignal,
  tools?: ToolSchema[],
): AsyncGenerator<StreamChunk> {
  const body: Record<string, unknown> = {
    model: CFG.model,
    messages,
    stream: true,
    stream_options: { include_usage: true },
  };
  // 空数组别发，有些服务端会把 tools: [] 当非法字段
  if (tools !== undefined && tools.length > 0) body.tools = tools;

  const res = await fetch(`${CFG.baseUrl}/chat/completions`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${CFG.apiKey}`,
    },
    body: JSON.stringify(body),
    signal: signal ?? null,
  });

  if (!res.ok) throw new Error(`HTTP ${res.status}: ${await res.text()}`);
  if (res.body === null) throw new Error("响应没有 body，无法按流读取");

  for await (const event of parseSse(res.body)) {
    if (event.data === "[DONE]") return; // 必须放在 JSON.parse 前面
    yield JSON.parse(event.data) as StreamChunk;
  }
}