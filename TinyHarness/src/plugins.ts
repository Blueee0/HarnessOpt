import type { Tool } from "./tools.ts";

export interface PluginContext {
  addTool(tool: Tool): void;
}

// 一个插件负责「注册自己的工具」；requires 声明它依赖哪些别的插件
export interface Plugin {
  name: string;
  requires?: string[];
  setup(ctx: PluginContext): void;
}

export class PluginContainer {
  private readonly plugins = new Map<string, Plugin>();
  private readonly tools = new Map<string, Tool>();

  use(plugin: Plugin): this {
    if (this.plugins.has(plugin.name)) {
      throw new Error(`插件重名：${plugin.name}`);
    }
    this.plugins.set(plugin.name, plugin);
    return this;
  }

  // 启动时一次性装配：排序、查依赖、查重名，全在这里失败
  build(): Map<string, Tool> {
    for (const plugin of this.order()) {
      plugin.setup({
        addTool: (tool) => {
          const name = tool.schema.function.name;
          if (this.tools.has(name)) {
            throw new Error(`工具重名：${name}（来自插件 ${plugin.name}）`);
          }
          this.tools.set(name, tool);
        },
      });
    }
    return this.tools;
  }

  // 按 requires 做拓扑排序；循环依赖和缺失依赖都在这里抓
  private order(): Plugin[] {
    const out: Plugin[] = [];
    const done = new Set<string>();
    const visiting: string[] = [];

    const visit = (name: string): void => {
      if (done.has(name)) return;
      const cycleAt = visiting.indexOf(name);
      if (cycleAt !== -1) {
        throw new Error(`插件循环依赖：${[...visiting.slice(cycleAt), name].join(" -> ")}`);
      }
      const plugin = this.plugins.get(name);
      if (plugin === undefined) throw new Error(`缺少插件依赖：${name}`);
      visiting.push(name);
      for (const dep of plugin.requires ?? []) visit(dep);
      visiting.pop();
      done.add(name);
      out.push(plugin);
    };

    for (const name of this.plugins.keys()) visit(name);
    return out;
  }
}

const timePlugin: Plugin = {
  name: "builtin.time",
  setup: ({ addTool }) => {
    addTool({
      schema: {
        type: "function",
        function: {
          name: "get_current_time",
          description: "获取当前本地时间，返回 ISO 8601 字符串",
          parameters: { type: "object", properties: {}, required: [] },
        },
      },
      run: async () => {
        const now = new Date();
        const pad = (n: number): string => String(n).padStart(2, "0");
        const tz = -now.getTimezoneOffset(); // 分钟，东八区 = 480
        const sign = tz >= 0 ? "+" : "-";
        const abs = Math.abs(tz);
        return (
          `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}` +
          `T${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}` +
          `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
        );
      },
    });
  },
};

const sleepPlugin: Plugin = {
  name: "builtin.sleep",
  setup: ({ addTool }) => {
    addTool({
      schema: {
        type: "function",
        function: {
          name: "sleep_ms",
          description: "等待指定毫秒数（0~10000）后返回实际等待的毫秒数",
          parameters: {
            type: "object",
            properties: {
              ms: { type: "number", description: "要等待的毫秒数，0~10000" },
            },
            required: ["ms"],
          },
        },
      },
      // 演示用：等待类工具标成需要审批（真实系统里标 shell / 写文件 / 删文件）
      requiresApproval: true,
      run: async (args, signal) => {
        const ms = Number(args["ms"]);
        if (!Number.isFinite(ms)) return "[error] ms 必须是数字";
        const wait = Math.max(0, Math.min(10_000, ms));
        await new Promise<void>((resolve, reject) => {
          if (signal?.aborted === true) {
            reject(new Error("sleep 被取消"));
            return;
          }
          const timer = setTimeout(resolve, wait);
          signal?.addEventListener(
            "abort",
            () => {
              clearTimeout(timer);
              reject(new Error("sleep 被取消"));
            },
            { once: true },
          );
        });
        return String(wait);
      },
    });
  },
};

export const builtinPlugins: Plugin[] = [timePlugin, sleepPlugin];

// 装配入口：主流程只调这一个，容器细节留在这一层
export function assembleBuiltinTools(): Map<string, Tool> {
  const container = new PluginContainer();
  for (const plugin of builtinPlugins) container.use(plugin);
  return container.build();
}