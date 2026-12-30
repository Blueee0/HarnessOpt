import { stdin, stdout, stderr } from "node:process";
import { createInterface } from "node:readline/promises";
import { CFG } from "./config.ts";
import { MAX_STEPS, runTurn } from "./agent.ts";
import type { TurnEvents } from "./agent.ts";
import { ToolRegistry } from "./registry.ts";
import type { ApprovalRequest } from "./registry.ts";
import { assembleBuiltinTools } from "./plugins.ts";
import { compactSession } from "./compact.ts";
import { attachMcpServers } from "./mcp.ts";
import type { Tool } from "./tools.ts";
import { addSubagentTool } from "./subagent.ts";
import {
  createSession,
  latestSession,
  listSessionIds,
  loadEvents,
  openSession,
  repairOpenTurn,
  toMessages,
} from "./session.ts";
import type { Session } from "./session.ts";

const PROMPT = "> ";
const rl = createInterface({ input: stdin, output: stdout, prompt: PROMPT });

let currentTurn: AbortController | null = null;
let exitArmed = false;

function onSigint(): void {
  if (currentTurn !== null) {
    currentTurn.abort();
    return;
  }

  if (!exitArmed) {
    exitArmed = true;
    stdout.write("\n[再按一次 Ctrl-C 退出，或输入 /exit]\n");
    if (rl.terminal) {
      rl.write(null, { ctrl: true, name: "k" });
      rl.write(null, { ctrl: true, name: "u" });
    }
    return;
  }

  stdout.write("\n[已退出]\n");
  rl.close();
}

rl.on("SIGINT", onSigint);
process.on("SIGINT", onSigint);

async function main(): Promise<void> {
  if (CFG.apiKey === "") {
    stderr.write("没有读到 API Key：先在 .env 里配置 OPENAI_API_KEY 再运行。\n");
    return;
  }

  let session: Session;
  const resumed = latestSession();

  if (resumed === null) {
    session = createSession();
    stdout.write(`新会话 ${session.id}\n文件 ${session.file}\n`);
  } else {
    session = resumed;
    // 先修半截轮次，再算消息数，否则会把要丢掉的那半轮也算进去
    const repaired = repairOpenTurn(session);
    const restored = toMessages(loadEvents(session)).length;
    stdout.write(`恢复会话 ${session.id}（${restored} 条消息）\n文件 ${session.file}\n`);
    if (repaired) {
      stdout.write("[上次异常退出：没跑完的那一轮已标记为取消]\n");
    }
  }
    stdout.write("\n输入问题回车发送；/new 新会话，/sessions 列表，/compact 压缩，/exit 退出。\n\n");

  let toolset: Map<string, Tool>;
  try {
    toolset = assembleBuiltinTools();
  } catch (error) {
    stderr.write(`工具装配失败：${(error as Error).message}\n`);
    return;
  }

  // MCP：读 mcp.json，起子进程，把远端工具注册进同一个工具集
  const mcp = await attachMcpServers(toolset);
  for (const server of mcp.servers) {
    stderr.write(
      server.error === undefined
        ? `MCP ${server.name}：注册 ${server.tools} 个工具\n`
        : `MCP ${server.name} 失败：${server.error}\n`,
    );
  }
  // 子 agent：给工具集装一个 spawn_subagent（深度 0）；子 agent 用独立 session
  addSubagentTool(toolset);

  const registry = new ToolRegistry(toolset);
  const tools = registry.schemas();
  stderr.write(`工具已装配：${tools.map((t) => t.function.name).join(", ")}\n\n`);

  try {
    stdout.write(PROMPT);

    for await (const line of rl) {
      const input = line.trim();
      exitArmed = false;

      if (input === "") {
        stdout.write(PROMPT);
        continue;
      }
      if (input === "/exit") break;

      if (input === "/new") {
        session = createSession();
        stdout.write(`\n新会话 ${session.id}\n文件 ${session.file}\n`);
        stdout.write(PROMPT);
        continue;
      }

      if (input === "/sessions") {
        for (const id of listSessionIds()) {
          const count = toMessages(loadEvents(openSession(id))).length;
          const mark = id === session.id ? "*" : " ";
          stdout.write(`${mark} ${id}  ${count} 条消息\n`);
        }
        stdout.write(PROMPT);
        continue;
      }

      if (input === "/compact") {
        const info = await compactSession(session);
        stdout.write(
          info.compacted
            ? `[压缩] ${info.removedTurns} 轮 → 摘要 ${info.summaryChars} 字（保留 ${info.keptTurns} 轮）\n`
            : `[压缩] 历史太短，没有压缩（当前 ${info.keptTurns} 轮）\n`,
        );
        stdout.write(PROMPT);
        continue;
      }

      const ac = new AbortController();
      currentTurn = ac;

      // 需要审批的工具统一走这里；提问期间按 Ctrl-C 会中止这次提问
      const approver = async (request: ApprovalRequest): Promise<boolean> => {
        const answer = await rl.question(
          `[审批] ${request.name} ${JSON.stringify(request.args)} → 允许吗？(y/N) `,
          { signal: ac.signal },
        );
        return answer.trim().toLowerCase() === "y";
      };

      // 展示层：把流式文字按行收尾，标记才不会和正文粘在一起
      let dirtyReasoning = false;
      let dirtyText = false;
      const flushLines = (): void => {
        if (dirtyReasoning) {
          stderr.write("\n");
          dirtyReasoning = false;
        }
        if (dirtyText) {
          stdout.write("\n");
          dirtyText = false;
        }
      };

      const events: TurnEvents = {
        onStep: (step) => {
          flushLines();
          stderr.write(`[step ${step}]\n`);
        },
        onReasoning: (delta) => {
          dirtyReasoning = true;
          stderr.write(delta);
        },
        onText: (delta) => {
          dirtyText = true;
          stdout.write(delta);
        },
        onToolCall: (name, args) => {
          flushLines();
          stderr.write(`[tool] ${name} ${args === "" ? "{}" : args}\n`);
        },
        onToolResult: (output) => {
          stderr.write(`[result] ${output}\n`);
        },
        onCompact: (info) => {
          stdout.write(`\n[压缩] ${info.removedTurns} 轮 → 摘要 ${info.summaryChars} 字（保留 ${info.keptTurns} 轮）\n`);
        },
      };

      try {
        const outcome = await runTurn({
          session,
          input,
          registry,
          schemas: tools,
          signal: ac.signal,
          approver,
          events,
        });
        flushLines();

        if (outcome.status === "empty") {
          stdout.write("[空回复：本轮作废]\n");
        } else if (outcome.status === "capped") {
          stdout.write(`[达到步数上限 ${MAX_STEPS}：本轮作废]\n`);
        } else if (outcome.status === "cancelled") {
          stdout.write("[已中断：这一轮作废]\n");
        } else if (outcome.status === "failed") {
          stdout.write(`[请求失败：这一轮作废] ${outcome.message}\n`);
        }
      } finally {
        currentTurn = null;
      }

      stdout.write(PROMPT);
    }
  } finally {
    rl.close();
  }
}

void main();