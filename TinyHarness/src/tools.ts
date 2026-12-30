export interface ToolParameterSchema {
  type: string; // "string" | "number" | "boolean" | "object" ...
  description?: string;
}

export interface ToolParameters {
  type: "object";
  properties: Record<string, ToolParameterSchema>;
  required: string[];
}

// OpenAI Chat Completions 的 wire format：顶层 tools 数组里每一项长这样
export interface ToolSchema {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: ToolParameters;
  };
}

// 工具执行时能拿到的调用方上下文：子 agent 靠它继承父级的审批人
export interface ToolRunContext {
  approver?: (request: { name: string; args: Record<string, unknown> }) => Promise<boolean>;
}

export interface Tool {
  schema: ToolSchema;
  // 需要人工审批才允许执行（危险/昂贵的工具标这个）
  requiresApproval?: boolean;
  // 长任务工具（比如派子 agent）覆盖注册表的默认超时
  timeoutMs?: number;
  // 约定：永远返回字符串，永远不抛——错误也变成字符串交给模型
  // signal 用于超时/取消：工具该在长任务里监听它
  run: (
    args: Record<string, unknown>,
    signal?: AbortSignal,
    context?: ToolRunContext,
  ) => Promise<string>;
}