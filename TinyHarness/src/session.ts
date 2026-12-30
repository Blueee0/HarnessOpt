import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { ToolCall, WireMessage } from "./types.ts";

const SESSIONS_DIR = ".sessions";

// 事件日志里只有这几类事；模型不认识它们，它们是给「派生 messages」用的
export type EventPayload =
  | { type: "turn_started" }
  | { type: "user_message"; content: string }
  | { type: "assistant_message"; content: string; reasoning?: string; toolCalls: ToolCall[] }
  | { type: "tool_result"; toolCallId: string; name: string; output: string }
  | { type: "turn_cancelled" }
  | { type: "max_rounds_reached" }
  | { type: "compacted"; removedTurns: number; keptTurns: number };

export type SessionEvent = EventPayload & { ts: string };

export interface Session {
  id: string;
  file: string;
}

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

// 目录名带时间戳，天然按创建顺序排序；尾部随机几位防同一秒内撞名
function newSessionId(): string {
  const now = new Date();
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  return `${stamp}-${randomUUID().slice(0, 4)}`;
}

export function createSession(): Session {
  const id = newSessionId();
  const dir = join(SESSIONS_DIR, id);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "session.v1.jsonl");
  appendFileSync(file, "");
  return { id, file };
}

// 追加一行；返回带时间戳的完整事件
export function appendEvent(session: Session, payload: EventPayload): SessionEvent {
  const event = { ...payload, ts: new Date().toISOString() } as SessionEvent;
  appendFileSync(session.file, `${JSON.stringify(event)}\n`, "utf8");
  return event;
}

export function loadEvents(session: Session): SessionEvent[] {
  if (!existsSync(session.file)) return [];
  const events: SessionEvent[] = [];
  for (const line of readFileSync(session.file, "utf8").split("\n")) {
    if (line.trim() === "") continue;
    try {
      events.push(JSON.parse(line) as SessionEvent);
    } catch {
      // 坏行跳过：一行坏了不该毁掉整份日志
    }
  }
  return events;
}

// 事件 → 模型能吃的 messages。这是全章最核心的一步：派生视图
export function toMessages(events: SessionEvent[]): WireMessage[] {
  const out: WireMessage[] = [];
  const turnMarks: number[] = [];
  let turnStart = 0;

  for (const event of events) {
    switch (event.type) {
      case "turn_started":
        turnStart = out.length;
        turnMarks.push(out.length);
        break;
      case "user_message":
        out.push({ role: "user", content: event.content });
        break;
      case "assistant_message": {
        const msg: WireMessage = { role: "assistant", content: event.content };
        if (event.reasoning !== undefined) msg.reasoning_content = event.reasoning;
        if (event.toolCalls.length > 0) msg.tool_calls = event.toolCalls;
        out.push(msg);
        break;
      }
      case "tool_result":
        out.push({ role: "tool", tool_call_id: event.toolCallId, content: event.output });
        break;
      case "turn_cancelled":
      case "max_rounds_reached":
        // 日志保留事实，派生时把没跑完的那一轮整段丢掉
        out.length = turnStart;
        break;
      case "compacted": {
        // 保留最近 keptTurns 轮，前面的整段折叠；摘要事件紧跟在 compacted 后追加
        const kept = Math.max(0, Math.min(event.keptTurns, turnMarks.length));
        const keepFrom = kept === 0 ? out.length : turnMarks[turnMarks.length - kept];
        out.splice(0, keepFrom);
        const keptMarks = turnMarks
          .slice(turnMarks.length - kept)
          .map((mark) => mark - keepFrom);
        turnMarks.splice(0, turnMarks.length, ...keptMarks);
        turnStart = Math.max(0, turnStart - keepFrom);
        break;
      }
    }
  }
  return out;
}

// ---- 6.2 读会话 ----

export function openSession(id: string): Session {
  return { id, file: join(SESSIONS_DIR, id, "session.v1.jsonl") };
}

// 目录名以时间戳开头，字典序 = 时间序
export function listSessionIds(): string[] {
  if (!existsSync(SESSIONS_DIR)) return [];
  return readdirSync(SESSIONS_DIR)
    .filter((name) => existsSync(join(SESSIONS_DIR, name, "session.v1.jsonl")))
    .sort();
}

export function latestSession(): Session | null {
  const ids = listSessionIds();
  const id = ids[ids.length - 1];
  return id === undefined ? null : openSession(id);
}

// 进程被强杀时最后一条 turn 没有收尾：补一条 turn_cancelled，让派生把它丢掉
export function repairOpenTurn(session: Session): boolean {
  let open = false;
  for (const event of loadEvents(session)) {
    switch (event.type) {
      case "turn_started":
        open = true;
        break;
      case "assistant_message":
        // 没有工具调用的 assistant 就是这一轮的收尾
        if (event.toolCalls.length === 0) open = false;
        break;
      case "turn_cancelled":
      case "max_rounds_reached":
        open = false;
        break;
    }
  }
  if (!open) return false;
  appendEvent(session, { type: "turn_cancelled" });
  return true;
}

export function sessionExists(id: string): boolean {
  return existsSync(join(SESSIONS_DIR, id, "session.v1.jsonl"));
}