import { assembleBuiltinTools } from "../src/plugins.ts";
import { ToolRegistry } from "../src/registry.ts";

const registry = new ToolRegistry(assembleBuiltinTools());

console.log("已注册工具:", registry.schemas().map((s) => s.function.name).join(", "));
console.log(JSON.stringify(registry.schemas(), null, 2));
console.log("调用结果:", await registry.execute("get_current_time", "{}"));
console.log("不存在的工具:", await registry.execute("no_such_tool", "{}"));
console.log("参数类型错:", await registry.execute("sleep_ms", '{"ms":"800"}'));