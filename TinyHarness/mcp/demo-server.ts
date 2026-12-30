import { createInterface } from "node:readline";

const TOOLS = [
  {
    name: "echo",
    description: "把 text 原样回声返回",
    inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
  },
  {
    name: "boom",
    description: "总是失败，用来观察工具自报失败（isError）时模型看到什么",
    inputSchema: { type: "object", properties: {}, required: [] },
  },
  {
    name: "slow",
    description: "先睡 ms 毫秒再返回，用来观察 MCP 自己的超时先于注册表超时",
    inputSchema: { type: "object", properties: { ms: { type: "number" } }, required: ["ms"] },
  },
];

function send(message: unknown): void {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

const rl = createInterface({ input: process.stdin });

rl.on("line", (line: string) => {
  if (line.trim() === "") return;

  let msg: { id?: number; method?: string; params?: { name?: string; arguments?: Record<string, unknown> } };
  try {
    msg = JSON.parse(line);
  } catch {
    send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } });
    return;
  }

  if (msg.method === "tools/list") {
    send({ jsonrpc: "2.0", id: msg.id, result: { tools: TOOLS } });
    return;
  }

  if (msg.method === "tools/call") {
    const args = msg.params?.arguments ?? {};

    if (msg.params?.name === "echo") {
      send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: `echo: ${String(args["text"] ?? "")}` }] } });
      return;
    }

    if (msg.params?.name === "boom") {
      send({ jsonrpc: "2.0", id: msg.id, result: { isError: true, content: [{ type: "text", text: "boom failed on purpose" }] } });
      return;
    }

    if (msg.params?.name === "slow") {
      const ms = Math.max(0, Math.min(10_000, Number(args["ms"] ?? 0)));
      setTimeout(() => {
        send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: `slept ${ms}ms` }] } });
      }, ms);
      return;
    }

    send({ jsonrpc: "2.0", id: msg.id, result: { isError: true, content: [{ type: "text", text: `unknown tool ${String(msg.params?.name)}` }] } });
    return;
  }

  send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: `unknown method ${String(msg.method)}` } });
});