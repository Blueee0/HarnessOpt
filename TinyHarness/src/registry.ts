import type { Tool, ToolParameters, ToolSchema } from "./tools.ts";

export interface ApprovalRequest {
  name: string;
  args: Record<string, unknown>;
}

export type Approver = (request: ApprovalRequest) => Promise<boolean>;

// 一次工具调用的上下文：各步骤往这里写，谁出问题谁返回错误字符串
interface ToolCallContext {
  name: string;
  rawArgs: string;
  signal: AbortSignal;
  approver?: Approver;
  timeoutMs: number;
  tool?: Tool;
  args?: Record<string, unknown>;
  output?: string;
}

// 返回 undefined = 放行；返回字符串 = 整条链路就此结束，这个字符串就是工具结果
type ToolStep = (ctx: ToolCallContext) => Promise<string | undefined> | string | undefined;

const DEFAULT_TIMEOUT_MS = 5000;

// 注册表：管理工具，并代理执行。执行过程是一条步骤链
export class ToolRegistry {
  private readonly tools: Map<string, Tool>;
  private readonly steps: ToolStep[];

  constructor(tools: Map<string, Tool>, options?: { timeoutMs?: number }) {
    this.tools = tools;
    const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;

    this.steps = [
      (ctx) => this.lookup(ctx),
      parseStep,
      validateStep,
      approvalStep,
      (ctx) => timeoutStep(ctx, timeoutMs),
      executeStep,
    ];
  }

  schemas(): ToolSchema[] {
    return [...this.tools.values()].map((tool) => tool.schema);
  }

  async execute(
    name: string,
    rawArgs: string,
    options?: { signal?: AbortSignal; approver?: Approver },
  ): Promise<string> {
    const ctx: ToolCallContext = {
      name,
      rawArgs,
      signal: options?.signal ?? new AbortController().signal,
      approver: options?.approver,
      timeoutMs: 0,
    };

    for (const step of this.steps) {
      const problem = await step(ctx);
      if (problem !== undefined) return problem;
    }

    return ctx.output ?? "";
  }

  private lookup(ctx: ToolCallContext): string | undefined {
    const tool = this.tools.get(ctx.name);
    if (tool === undefined) return `[error] 没有叫 ${ctx.name} 的工具`;
    ctx.tool = tool;
    return undefined;
  }
}

function parseStep(ctx: ToolCallContext): string | undefined {
  if (ctx.rawArgs.trim() === "") {
    ctx.args = {};
    return undefined;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(ctx.rawArgs);
  } catch {
    return `[error] 参数不是合法 JSON：${ctx.rawArgs}`;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return "[error] 参数必须是 JSON 对象";
  }

  ctx.args = parsed as Record<string, unknown>;
  return undefined;
}

function validateStep(ctx: ToolCallContext): string | undefined {
  if (ctx.tool === undefined || ctx.args === undefined) {
    return "[error] 内部错误：缺少工具或参数";
  }
  const problem = validateArgs(ctx.tool.schema.function.parameters, ctx.args);
  return problem === null ? undefined : `[error] ${problem}`;
}

async function approvalStep(ctx: ToolCallContext): Promise<string | undefined> {
  if (ctx.tool === undefined || ctx.tool.requiresApproval !== true) return undefined;

  const allowed =
    ctx.approver === undefined ? false : await ctx.approver({ name: ctx.name, args: ctx.args ?? {} });
  return allowed ? undefined : `[error] 用户拒绝执行工具 ${ctx.name}`;
}

function timeoutStep(ctx: ToolCallContext, defaultTimeoutMs: number): string | undefined {
  // 工具可以自带预算（比如派子 agent），没写就用注册表默认值
  const timeoutMs = ctx.tool?.timeoutMs ?? defaultTimeoutMs;
  if (timeoutMs <= 0) return undefined;
  ctx.timeoutMs = timeoutMs;
  // 自己的超时 + 外部的取消信号，谁先到算谁
  ctx.signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(timeoutMs)]);
  return undefined;
}

async function executeStep(ctx: ToolCallContext): Promise<string | undefined> {
  if (ctx.tool === undefined || ctx.args === undefined) {
    return "[error] 内部错误：缺少工具或参数";
  }

  try {
    ctx.output = await ctx.tool.run(ctx.args, ctx.signal, { approver: ctx.approver });
    return undefined;
  } catch (error) {
    const reason = ctx.signal.reason as { name?: string } | undefined;
    if (ctx.signal.aborted && reason?.name === "TimeoutError") {
      return `[error] 工具超时（${ctx.timeoutMs}ms）`;
    }
    if (ctx.signal.aborted) throw error; // 用户取消：让整轮作废，不降级成字符串
    return `[error] 工具执行失败：${(error as Error).message}`;
  }
}

function validateArgs(schema: ToolParameters, args: Record<string, unknown>): string | null {
  for (const key of schema.required) {
    if (!(key in args)) return `缺少必填参数 ${key}`;
  }

  for (const [key, def] of Object.entries(schema.properties)) {
    if (!(key in args)) continue;
    if (!checkType(def.type, args[key])) {
      return `参数 ${key} 应该是 ${def.type}，实际是 ${describe(args[key])}`;
    }
  }

  return null;
}

function checkType(type: string, value: unknown): boolean {
  switch (type) {
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "boolean":
      return typeof value === "boolean";
    case "array":
      return Array.isArray(value);
    case "object":
      return typeof value === "object" && value !== null && !Array.isArray(value);
    default:
      return true;
  }
}

function describe(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}