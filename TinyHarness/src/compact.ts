import { chat } from "./llm.ts";
import { appendEvent, loadEvents, toMessages } from "./session.ts";
import type { Session, SessionEvent } from "./session.ts";
import type { WireMessage } from "./types.ts";

const DEFAULT_KEEP_TURNS = 2;
// 粗略估算阈值（字符数）。可用 HARNESS_COMPACT_CHARS 覆盖，方便调试
const DEFAULT_THRESHOLD_CHARS = Number(process.env.HARNESS_COMPACT_CHARS ?? 4000);
const MAX_TOOL_OUTPUT_IN_TRANSCRIPT = 300;

export interface CompactInfo {
  compacted: boolean;
  removedTurns: number;
  keptTurns: number;
  summaryChars: number;
}

export interface CompactOptions {
  keepTurns?: number;
  thresholdChars?: number;
  signal?: AbortSignal;
  // 测试时可注入假摘要器，避免真调模型
  summarize?: (transcript: string, signal?: AbortSignal) => Promise<string>;
}

// 粗略估算：按字符数算，中文场景比 token 数直观
export function estimateChars(messages: WireMessage[]): number {
  let total = 0;
  for (const message of messages) {
    total += message.content.length;
    for (const call of message.tool_calls ?? []) total += call.function.arguments.length;
  }
  return total;
}

// 以 turn_started 为边界切轮：整轮折叠，不拆工具调用对
function splitTurns(events: SessionEvent[]): SessionEvent[][] {
  const turns: SessionEvent[][] = [];
  let current: SessionEvent[] | null = null;

  for (const event of events) {
    if (event.type === "turn_started") {
      current = [];
      turns.push(current);
    }
    if (current !== null) current.push(event);
  }

  return turns;
}

function renderTranscript(turns: SessionEvent[][]): string {
  const lines: string[] = [];

  for (const events of turns) {
    for (const event of events) {
      if (event.type === "user_message") {
        lines.push(`用户：${event.content}`);
      } else if (event.type === "assistant_message") {
        const names = event.toolCalls.map((call) => call.function.name).join("、");
        const suffix = names === "" ? "" : `（调用工具：${names}）`;
        if (event.content !== "") lines.push(`助手：${event.content}${suffix}`);
        else if (suffix !== "") lines.push(`助手：${suffix}`);
      } else if (event.type === "tool_result") {
        const output =
          event.output.length > MAX_TOOL_OUTPUT_IN_TRANSCRIPT
            ? `${event.output.slice(0, MAX_TOOL_OUTPUT_IN_TRANSCRIPT)}…`
            : event.output;
        lines.push(`工具 ${event.name} 返回：${output}`);
      }
    }
  }

  return lines.join("\n");
}

const SUMMARY_INSTRUCTION =
  "下面是从一段对话里截取的历史（含工具调用结果）。请用简洁的中文总结：用户的目标、已确认的事实和结论、" +
  "做过的操作与关键结果、还没完成的事项。只输出摘要正文，不要客套，不要复述原文。";

async function summarizeWithModel(transcript: string, signal?: AbortSignal): Promise<string> {
  const summary = await chat(
    [
      { role: "system", content: "你是对话摘要器。" },
      { role: "user", content: `${SUMMARY_INSTRUCTION}\n\n---\n${transcript}` },
    ],
    signal,
  );
  return summary.trim();
}

export async function compactSession(
  session: Session,
  options: CompactOptions = {},
): Promise<CompactInfo> {
  const keepTurns = options.keepTurns ?? DEFAULT_KEEP_TURNS;
  const turns = splitTurns(loadEvents(session));

  if (turns.length <= keepTurns) {
    return { compacted: false, removedTurns: 0, keptTurns: turns.length, summaryChars: 0 };
  }

  const removed = turns.slice(0, turns.length - keepTurns);
  const transcript = renderTranscript(removed);
  const summarize = options.summarize ?? summarizeWithModel;
  const summary = await summarize(transcript, options.signal);

  // 只追加：先记「折叠了几轮、保留几轮」，再记摘要正文
  appendEvent(session, {
    type: "compacted",
    removedTurns: removed.length,
    keptTurns: keepTurns,
  });
  appendEvent(session, {
    type: "assistant_message",
    content: `【此前对话摘要】${summary}`,
    toolCalls: [],
  });

  return {
    compacted: true,
    removedTurns: removed.length,
    keptTurns: keepTurns,
    summaryChars: summary.length,
  };
}

// 超过阈值才压；没超返回 null
export async function maybeCompact(
  session: Session,
  options: CompactOptions = {},
): Promise<CompactInfo | null> {
  const chars = estimateChars(toMessages(loadEvents(session)));
  const threshold = options.thresholdChars ?? DEFAULT_THRESHOLD_CHARS;
  if (chars < threshold) return null;
  return compactSession(session, options);
}