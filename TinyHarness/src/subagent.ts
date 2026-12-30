import { stderr } from "node:process";
import { runTurn } from "./agent.ts";
import type { TurnEvents } from "./agent.ts";
import { ToolRegistry } from "./registry.ts";
import { createSession } from "./session.ts";
import type { Tool } from "./tools.ts";

export const SUBAGENT_TOOL_NAME = "spawn_subagent";

const DEFAULT_MAX_DEPTH = Number(process.env.HARNESS_SUBAGENT_DEPTH ?? 1);
const DEFAULT_TIMEOUT_MS = 120_000;
const SUBAGENT_PROMPT_SUFFIX =
  "你是父 agent 派来的子 agent。独立完成下面这个任务，做完直接给出最终结果；" +
  "不要向用户提问，也不要等待额外指令。";

export interface SubagentOptions {
  name?: string;
  maxDepth?: number;
  timeoutMs?: number;
}

interface SubagentToolConfig {
  name: string;
  depth: number;
  maxDepth: number;
  timeoutMs: number;
}

// 取消必须抛 AbortError：上层靠 name 区分「本轮作废」和「工具失败」
function makeAbortError(): Error {
  const error = new Error("子 agent 已取消");
  error.name = "AbortError";
  return error;
}

// 子 agent 的展示策略：过程标记透传，正文与推理不直接上屏，最终答复由工具结果带回
function subagentEvents(depth: number): TurnEvents {
  const tag = `[子${depth}] `;
  return {
    onStep: (step) => stderr.write(`${tag}step ${step}\n`),
    onReasoning: () => {},
    onText: () => {},
    onToolCall: (name, args) => {
      stderr.write(`${tag}tool ${name} ${args === "" ? "{}" : args}\n`);
    },
    onToolResult: (output) => {
      stderr.write(`${tag}result ${output}\n`);
    },
  };
}

export function createSubagentTool(parentToolset: Map<string, Tool>, config: SubagentToolConfig): Tool {
  return {
    schema: {
      type: "function",
      function: {
        name: config.name,
        description:
          "派一个子 agent 独立完成一个任务。子 agent 有自己的会话与上下文，只把最终答复作为工具结果返回。" +
          `当前深度 ${config.depth}，上限 ${config.maxDepth}。`,
        parameters: {
          type: "object",
          properties: {
            task: { type: "string", description: "交给子 agent 的完整任务描述" },
          },
          required: ["task"],
        },
      },
    },
    // 子 agent 可能跑很久，给它单独的超时预算，别被注册表的 5 秒默认掐死
    timeoutMs: config.timeoutMs,
    run: async (args, signal, context) => {
      const task = typeof args["task"] === "string" ? args["task"].trim() : "";
      if (task === "") return "[error] task 不能为空";

      if (config.depth >= config.maxDepth) {
        return `[error] 子 agent 深度已达上限（${config.maxDepth}），不能再派生子 agent`;
      }

      // 子 agent 拿一份工具集副本，但换成「下一层」的 spawn 工具：深度不会再往上涨
      const childToolset = new Map(parentToolset);
      childToolset.set(
        config.name,
        createSubagentTool(parentToolset, { ...config, depth: config.depth + 1 }),
      );

      const childRegistry = new ToolRegistry(childToolset);
      const childSession = createSession();

      const outcome = await runTurn({
        session: childSession,
        input: `${SUBAGENT_PROMPT_SUFFIX}\n\n任务：${task}`,
        registry: childRegistry,
        schemas: childRegistry.schemas(),
        signal: signal ?? new AbortController().signal,
        approver: context?.approver,
        events: subagentEvents(config.depth + 1),
      });

      switch (outcome.status) {
        case "done":
          return outcome.reply === "" ? "（子 agent 没有给出文本）" : outcome.reply;
        case "empty":
          return "[error] 子 agent 空回复，本轮已作废";
        case "capped":
          return "[error] 子 agent 达到步数上限";
        case "failed":
          return `[error] 子 agent 失败：${outcome.message ?? "未知错误"}`;
        case "cancelled":
          throw makeAbortError();
      }
    },
  };
}

// 把 spawn_subagent 装进工具集；父 agent 的深度是 0
export function addSubagentTool(toolset: Map<string, Tool>, options: SubagentOptions = {}): void {
  const name = options.name ?? SUBAGENT_TOOL_NAME;
  const maxDepth = options.maxDepth ?? DEFAULT_MAX_DEPTH;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  toolset.set(name, createSubagentTool(toolset, { name, depth: 0, maxDepth, timeoutMs }));
}