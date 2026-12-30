import { spawn } from "node:child_process";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import type { Tool, ToolParameterSchema, ToolParameters, ToolSchema } from "./tools.ts";

export interface McpServerConfig {
  command: string;
  args?: string[];
  env?: Record<string, string>;
  timeoutMs?: number;
}

export interface McpConfig {
  mcpServers?: Record<string, McpServerConfig>;
}

// 传输层抽象：生产环境是子进程 stdio，测试里可以塞两个 PassThrough
export interface McpTransport {
  input: Readable;
  output: Writable;
  close(): void;
  // 子进程起不来 / 中途出错时，把错误交给客户端，别让进程崩在未处理的 error 事件上
  onError?(handler: (error: Error) => void): void;
}

export interface McpToolInfo {
  name: string;
  description?: string;
  inputSchema?: unknown;
}

export interface McpReport {
  servers: Array<{ name: string; tools: number; error?: string }>;
  tools: string[];
}

interface Pending {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

interface RpcMessage {
  id?: number | null;
  result?: unknown;
  error?: { message?: string };
}

// 取消必须抛 AbortError：agent 靠 name 区分「本轮作废」和「工具失败」
function makeAbortError(): Error {
  const error = new Error("已取消");
  error.name = "AbortError";
  return error;
}

// JSON-RPC over 行协议：一行一个 JSON，按 id 配对请求和响应
export class McpClient {
  private readonly transport: McpTransport;
  private readonly timeoutMs: number;
  private readonly pending = new Map<number, Pending>();
  private nextId = 1;
  private closed = false;

  constructor(transport: McpTransport, options?: { timeoutMs?: number }) {
    this.transport = transport;
    this.timeoutMs = options?.timeoutMs ?? 8000;

    const rl = createInterface({ input: transport.input });
    rl.on("line", (line) => this.onLine(line));
    rl.on("close", () => this.failAll(new Error("MCP 连接已关闭")));
    transport.onError?.((error) => this.failAll(error));
  }

  request(method: string, params: unknown, signal?: AbortSignal): Promise<unknown> {
    if (this.closed) return Promise.reject(new Error("MCP 连接已关闭"));
    if (signal?.aborted === true) return Promise.reject(makeAbortError());

    const id = this.nextId;
    this.nextId += 1;

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP 请求超时（${this.timeoutMs}ms）`));
      }, this.timeoutMs);

      const onAbort = (): void => {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(makeAbortError());
      };
      signal?.addEventListener("abort", onAbort, { once: true });

      this.pending.set(id, {
        resolve: (value) => {
          signal?.removeEventListener("abort", onAbort);
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          signal?.removeEventListener("abort", onAbort);
          clearTimeout(timer);
          reject(error);
        },
      });

      this.transport.output.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.failAll(new Error("MCP 连接已关闭"));
    this.transport.close();
  }

  private onLine(line: string): void {
    if (line.trim() === "") return;

    let message: RpcMessage;
    try {
      message = JSON.parse(line) as RpcMessage;
    } catch {
      return; // 服务端可能往同一路打日志，忽略坏行
    }
    if (typeof message.id !== "number") return;

    const entry = this.pending.get(message.id);
    if (entry === undefined) return;
    this.pending.delete(message.id);

    if (message.error !== undefined) {
      entry.reject(new Error(message.error.message ?? "MCP 错误"));
    } else {
      entry.resolve(message.result);
    }
  }

  private failAll(error: Error): void {
    for (const entry of this.pending.values()) entry.reject(error);
    this.pending.clear();
  }
}

function spawnTransport(config: McpServerConfig): McpTransport {
  const child: ChildProcessWithoutNullStreams = spawn(config.command, config.args ?? [], {
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, ...(config.env ?? {}) },
  });

  // 子进程的 stderr 是它自己的日志，不参与协议
  child.stderr.on("data", () => {});

  return {
    input: child.stdout,
    output: child.stdin,
    close: () => child.kill(),
    onError: (handler) => child.on("error", handler),
  };
}

export function loadMcpConfig(path = "mcp.json"): McpConfig | null {
  if (!existsSync(path)) return null;
  return JSON.parse(readFileSync(path, "utf8")) as McpConfig;
}

export function normalizeParameters(input: unknown): ToolParameters {
  const schema = input as Partial<ToolParameters> | undefined;
  return {
    type: "object",
    properties: (schema?.properties ?? {}) as Record<string, ToolParameterSchema>,
    required: schema?.required ?? [],
  };
}

// 把一个 MCP 工具包成本地 Tool：模型看到的还是 schema，执行时转成 JSON-RPC
export function wrapMcpTool(serverName: string, info: McpToolInfo, client: McpClient): Tool {
  const name = `mcp_${serverName}_${info.name}`;
  const schema: ToolSchema = {
    type: "function",
    function: {
      name,
      description: info.description ?? `MCP 工具 ${info.name}`,
      parameters: normalizeParameters(info.inputSchema),
    },
  };

  return {
    schema,
    run: async (args, signal) => {
      const result = await client.request("tools/call", { name: info.name, arguments: args }, signal);
      const payload = result as {
        content?: Array<{ type?: string; text?: string }>;
        isError?: boolean;
      };
      const text = (payload.content ?? []).map((item) => item.text ?? "").join("\n").trim();
      if (payload.isError === true) return `[error] ${text || "MCP 工具执行失败"}`;
      return text === "" ? "（空结果）" : text;
    },
  };
}

// 读 mcp.json，起子进程，把远端工具注册进同一个工具集
export async function attachMcpServers(
  toolset: Map<string, Tool>,
  options?: { configPath?: string; timeoutMs?: number },
): Promise<McpReport> {
  const report: McpReport = { servers: [], tools: [] };
  const config = loadMcpConfig(options?.configPath ?? "mcp.json");
  if (config === null) return report;

  for (const [name, serverConfig] of Object.entries(config.mcpServers ?? {})) {
    let transport: McpTransport;
    try {
      transport = spawnTransport(serverConfig);
    } catch (error) {
      report.servers.push({ name, tools: 0, error: (error as Error).message });
      continue;
    }

    const client = new McpClient(transport, { timeoutMs: serverConfig.timeoutMs ?? options?.timeoutMs });

    try {
      const listed = (await client.request("tools/list", {})) as { tools?: McpToolInfo[] };
      const tools = listed.tools ?? [];

      for (const info of tools) {
        const wrapped = wrapMcpTool(name, info, client);
        const toolName = wrapped.schema.function.name;
        if (toolset.has(toolName)) {
          report.servers.push({ name, tools: 0, error: `工具重名：${toolName}` });
          continue;
        }
        toolset.set(toolName, wrapped);
        report.tools.push(toolName);
      }

      report.servers.push({ name, tools: tools.length });
    } catch (error) {
      report.servers.push({ name, tools: 0, error: (error as Error).message });
      client.close();
    }
  }

  return report;
}