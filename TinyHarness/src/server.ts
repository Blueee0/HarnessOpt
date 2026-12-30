import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { runTurn } from "./agent.ts";
import type { TurnEvents } from "./agent.ts";
import { ToolRegistry } from "./registry.ts";
import type { Approver } from "./registry.ts";
import { assembleBuiltinTools } from "./plugins.ts";
import { compactSession } from "./compact.ts";
import { addSubagentTool } from "./subagent.ts";
import { attachMcpServers } from "./mcp.ts";
import {
  createSession,
  listSessionIds,
  loadEvents,
  openSession,
  repairOpenTurn,
  sessionExists,
  toMessages,
} from "./session.ts";
import type { Session } from "./session.ts";

const PORT = Number(process.env.PORT ?? 8787);
// 服务端没有终端可问：「自动放行」只为演示，真实部署该换成 HTTP 审批或直接禁止
const AUTO_APPROVE = process.env.HARNESS_AUTO_APPROVE === "1";

const toolset = assembleBuiltinTools();
const mcp = await attachMcpServers(toolset);
for (const server of mcp.servers) {
  console.log(
    server.error === undefined
      ? `MCP ${server.name}：注册 ${server.tools} 个工具`
      : `MCP ${server.name} 失败：${server.error}`,
  );
}
addSubagentTool(toolset);
console.log("子 agent：已启用（spawn_subagent）");
const registry = new ToolRegistry(toolset);
const schemas = registry.schemas();

// 正在跑的会话：避免并发请求在同一会话上互相「修半截轮次」
const activeSessions = new Set<string>();

function sendEvent(res: ServerResponse, event: string, data: unknown): void {
  if (res.writableEnded || res.destroyed) return;
  res.write(`event: ${event}\n`);
  res.write(`data: ${JSON.stringify(data)}\n\n`);
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

async function handleChat(req: IncomingMessage, res: ServerResponse): Promise<void> {
  let payload: unknown;
  try {
    payload = JSON.parse(await readBody(req));
  } catch {
    sendJson(res, 400, { error: "请求体必须是 JSON" });
    return;
  }

  const body = payload as { sessionId?: unknown; input?: unknown };
  const input = typeof body.input === "string" ? body.input.trim() : "";
  if (input === "") {
    sendJson(res, 400, { error: "input 不能为空" });
    return;
  }

  const rawId = typeof body.sessionId === "string" ? body.sessionId : undefined;
  if (rawId !== undefined && !/^[A-Za-z0-9_-]{1,64}$/.test(rawId)) {
    sendJson(res, 400, { error: "sessionId 不合法" });
    return;
  }
  if (rawId !== undefined && !sessionExists(rawId)) {
    sendJson(res, 404, { error: "会话不存在" });
    return;
  }

  const session: Session = rawId === undefined ? createSession() : openSession(rawId);
  if (rawId !== undefined && !activeSessions.has(rawId)) repairOpenTurn(session);

  const ac = new AbortController();
  res.on("close", () => ac.abort());

  res.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
    connection: "keep-alive",
  });

  activeSessions.add(session.id);
  sendEvent(res, "session", { sessionId: session.id });

  try {
    const events: TurnEvents = {
        onStep: (step) => sendEvent(res, "step", { step }),
        onReasoning: (delta) => sendEvent(res, "reasoning", { delta }),
        onText: (delta) => sendEvent(res, "text", { delta }),
        onToolCall: (name, args) => sendEvent(res, "tool_call", { name, args }),
        onToolResult: (output) => sendEvent(res, "tool_result", { output }),
        onCompact: (info) => sendEvent(res, "compacted", info),
    };

    const approver: Approver | undefined = AUTO_APPROVE ? async () => true : undefined;

    const outcome = await runTurn({
      session,
      input,
      registry,
      schemas,
      signal: ac.signal,
      approver,
      events,
    });
    sendEvent(res, "done", { status: outcome.status, reply: outcome.reply, message: outcome.message });
  } catch (error) {
    sendEvent(res, "error", { message: (error as Error).message });
  } finally {
    activeSessions.delete(session.id);
    if (!res.writableEnded) res.end();
  }
}

const server = createServer((req, res) => {
  void (async () => {
    const url = req.url ?? "/";

    if (req.method === "GET" && url === "/sessions") {
      const sessions = listSessionIds().map((id) => ({
        id,
        messages: toMessages(loadEvents(openSession(id))).length,
        active: activeSessions.has(id),
      }));
      sendJson(res, 200, { sessions });
      return;
    }

    if (req.method === "POST" && url === "/chat") {
      await handleChat(req, res);
      return;
    }

    if (req.method === "POST" && url === "/compact") {
      let payload: unknown;
      try {
        payload = JSON.parse(await readBody(req));
      } catch {
        sendJson(res, 400, { error: "请求体必须是 JSON" });
        return;
      }
      const id = (payload as { sessionId?: unknown }).sessionId;
      if (typeof id !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(id)) {
        sendJson(res, 400, { error: "sessionId 不合法" });
        return;
      }
      if (!sessionExists(id)) {
        sendJson(res, 404, { error: "会话不存在" });
        return;
      }
      const info = await compactSession(openSession(id));
      sendJson(res, 200, info);
      return;
    }

    sendJson(res, 404, { error: "not found" });
  })();
});

server.listen(PORT, () => {
  console.log(`harness 服务已启动: http://127.0.0.1:${PORT}`);
  console.log(`工具: ${schemas.map((s) => s.function.name).join(", ")}`);
  console.log(`审批策略: ${AUTO_APPROVE ? "自动放行（演示用）" : "默认拒绝"}`);
});