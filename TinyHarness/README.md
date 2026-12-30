## TinyHarness

> 参考教程：腾讯云开发者平台 - 从0到1手搓一个 Agent Harness
> 
> 
> 多轮上下文 → 工具调用 → agent loop → session 持久化 → 工具系统 → 对外协议 → 上下文压缩 → MCP → subagent
> 

### 最小对话层

- 对话：接收用户输入，返回模型答案、
    
    ```tsx
    const res = await fetch(`${cfg.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${cfg.apiKey}`,
      },
      body: JSON.stringify({ ...req, stream: false }),
    });
    ```
    
- 中断输入
    
    这里用 once 而不是 on：第一次 Ctrl-C 取消请求后，监听器被移除，第二次 Ctrl-C 就走 Node 默认行为直接退出，保证一定能退出去。
    
    ```tsx
    const ac = new AbortController();
    process.once('SIGINT', () => ac.abort());
    ```
    
- 流式输出
    
    `fetch 字节流 → parseSse（拆成事件）→ JSON.parse → StreamChunk → main 打印`
    
    核心是**请求时多带两个参数**：`stream: true` 和 `stream_options.include_usage: true。`前者告诉服务端返回 SSE 流而不是一次性的 JSON；后者不加的话，流的最后一片不带 usage，后面做 token 统计和上下文压缩就没数据可用了，这个参数很容易漏。
    
    ```tsx
    for await (const ev of parseSse(res.body)) {
      if (ev.data === '[DONE]') return;
      yield JSON.parse(ev.data) as WireStreamChunk;
    }
    ```
    

### 多轮上下文（会话状态控制）

- **多轮对话**
    
    所有历史都在 messages 里，模型自然就知道上下文了。模型本身是没有记忆的，它的「记忆」就是每次请求时，我们把历史消息全发过去。
    
    - 单轮对话时 messages 只有 system 和 user：
        
        ```json
        [
          { "role": "system", "content": "You are a helpful assistant." },
          { "role": "user", "content": "我叫小明" }
        ]
        ```
        
    - 多轮对话时，就是不断往 messages 里追加最新的消息。
        
        ```json
        [
          { "role": "system", "content": "You are a helpful assistant." },
          { "role": "user", "content": "我叫小明" },
          { "role": "assistant", "content": "你好，小明！很高兴认识你 😊 有什么我可以帮你的吗？" },
          { "role": "user", "content": "我叫什么" }
        ]
        ```
        
    - 核心代码段：
        
        ```tsx
        const history: WireMessage[] = [{ role: 'system', content: SYSTEM_PROMPT }];
        try {
          process.stdout.write(USER_PREFIX);
          for await (const line of rl) {
            const input = line.trim();
            if (input === '') {
              process.stdout.write(USER_PREFIX);
              continue;
            }
            history.push({ role: 'user', content: input });
            process.stdout.write(ASSISTANT_PREFIX);
            const reply = await chat(history, signal);
            history.push({ role: 'assistant', content: reply });
            process.stdout.write(USER_PREFIX);
          }
          return 0;
        } finally {
          rl.close();
        }
        ```
        
        - 注意：
            1. history 一定要定义在循环外，放进循环里每轮都会被重置，模型永远看不到上一轮。
            2. 思考过程不需要回填到 assistant 消息里。
                1. **协议层：DeepSeek 自己就是这么规定的。** 官方文档写得很明确：请求**不带 `tools`** 时，`reasoning_content` 不需要回传，即使传了也会被忽略、不会被拼进上下文；请求**带 `tools`** 时，必须把所有历史轮次的 `reasoning_content` 全部回传，漏了直接 400——因为工具调用时模型需要「续上」自己上一步的推理，上下文必须是连续的。
                2. **语义层：它是 scratchpad。** 草稿里有试错、自我否定、对用户的猜测。它是「产生答案的过程」，不是「对外做出的承诺」。回灌会让模型下一轮看到自己上一轮的半成品思路，被自己的草稿带偏，甚至复读同一条推理。对话记录应该只保留承诺面——我说了什么、它答了什么。
- **会话控制**
    
    Ctrl-C 只取消当前这一轮，按两次Ctrl+C才正式退出。注意，回答到一半按 Ctrl-C，当前这一轮会被打断，而且这一轮不会记录到历史里。
    
    ```tsx
    // 正在请求时（turn 不为 null），Ctrl-C 只取消这一轮；空闲时第一次 Ctrl-C 只提示，第二次才退出，防止误触把整段历史丢了。这里用的是 process.on 而不是 once，会一直监听，直到调用 close() 才结束。
    let turn: AbortController | null = null;
    let quitArmed = false;
    
    const onSigint = (): void => {
      if (turn !== null) {
        turn.abort();
        return;
      }
      if (quitArmed) {
        rl.close();
        return;
      }
      quitArmed = true;
      process.stdout.write('\n再按一次 Ctrl-C 退出，或输入 /exit\n');
      process.stdout.write(USER_PREFIX);
    };
    process.on('SIGINT', onSigint);
    ```
    

### **工具调用**

- **工具调用的基本流程：**
    - 请求里带 tools（模型看到有哪些能力）
    - 模型回 tool_calls（不是文本，是"调用请求"）
    - harness 执行 → 追加 role:"tool" 的结果消息 → 再请求一次
    - 模型基于结果回答。
    
    先传入 tools 告诉模型有哪些工具，然后在处理模型返回时判断有没有 toolCalls，有的话就从工具库里找到对应工具执行，把结果塞进 messages，再发起下一次请求，直到拿到最终结果。
    
    这里要设一个最大轮数，demo 里给的是 5。设太大的话，模型一旦思考方向错了，就会一直调工具，成本蹭蹭往上涨。
    
- **定义工具与注册表**
    
    首先要让模型知道有哪些工具，在请求里新增一个 tools 字段：
    
    ```tsx
    // OpenAI Chat Completions 的 wire format：顶层 tools 数组里每一项长这样
    export interface ToolSchema {
      type: "function";
      function: {
        name: string;
        description: string;
        parameters: ToolParameters;
      };
    }
    ```
    
- **协议字段与流式拼装（把 `tools` 塞进请求，处理 `tool_calls` 分片）**
    
    把Tools的执行结果塞进 messages，再发一次请求。
    
    注意：这里需要额外处理`reasoning_content`，因为带 `tools` 的请求，DeepSeek 要求把历史 assistant 的 reasoning 一起回传。
    
    ```tsx
    [
      { "role": "system", "content": "You are a helpful assistant." },
      { "role": "user", "content": "现在几点？" },
      {  // assistant 这条是第一次请求的结果，表示要调用工具，带着这次调用的 id
        "role": "assistant",
        "content": "",
        "tool_calls": [
          {
            "id": "chatcmpl-tool-9f9cc0150e1d1dda",
            "type": "function",
            "function": { "name": "get_current_time", "arguments": "{}" }
          }
        ]
      },
      {  // role 为 tool 的这条是工具执行结果，tool_call_id 用来对应前面那次调用，content 是调用结果。
        "role": "tool",
        "tool_call_id": "chatcmpl-tool-9f9cc0150e1d1dda", 
        "content": "2026-12-20T08:05:52.922Z"
      }
    ]
    ```
    

### Agent Loop

- **Agent Loop的概念：**
    
    agent loop 其实上一节已经出现了：不断循环请求，直到模型给出最终结果，上限是我们设的最大轮数。一次完整的 loop，最后一轮一定是没有工具调用、直接给出文字结果的。
    
    ```tsx
    for (let round = 1; round <= maxRounds; round++) {
      process.stderr.write(`[round ${round}/${maxRounds}]\n`);
    
      const { text, toolCalls } = await chat(messages, signal, wireTools);
      // ...
    }
    ```
    
- **并行工具调用**
    
    loop 里还有一个点是并行工具调用。上一节说过，模型返回的 toolCalls 是个数组，一次可能要调好几个工具，为了快一点，可以并行执行：
    
    ```tsx
    const results = await Promise.all(
      toolCalls.map(async (call) => ({ call, output: await executeTool(tools, call) })),
    );
    
    for (const { call, output } of results) {
      process.stderr.write(`${TOOL_PREFIX}${call.function.name}(${call.function.arguments}) → ${output}\n`);
      messages.push({ role: 'tool', tool_call_id: call.id, content: output });
    }
    ```
    

### Session 持久化存储

- **事件追加**
    
    目前所有历史都存在 messages 数组里，进程一结束就没了。所以要把所有内容按固定格式存下来，把之前直接操作 messages 的地方，改成写文件。
    
    session 里存着当前会话的唯一 id 和对应的文件地址。
    
    对话开始时创建一个 session，也就是生成一个唯一 id 和对应的文件，之后每次调用 appendEvent，就在文件末尾追加一行 JSON。
    
    image.png
    
- **读取会话**
    
    现在所有数据都存到文件里了，每一行是一个事件。但这个格式 llm 不认识，所以每次发请求前，要先把文件里的事件转成模型需要的 messages 格式。
    
    ```tsx
    const out: WireMessage[] = [];
    let turnStart = 0;
    for (const event of events) {
      switch (event.type) {
        case 'user_message':
          turnStart = out.length;
          out.push({ role: 'user', content: event.content });
          break;
    
        case 'assistant_message':
          out.push(
            event.toolCalls.length > 0
              ? { role: 'assistant', content: event.content, tool_calls: event.toolCalls }
              : { role: 'assistant', content: event.content },
          );
          break;
    
        case 'tool_result':
          out.push({ role: 'tool', tool_call_id: event.toolCallId, content: event.output });
          break;
    
        case 'turn_cancelled':
          out.length = turnStart;
          break;
    
        case 'max_rounds_reached':
          break;
      }
    }
    ```
    
    比如输入是 user_message，输出就是 `{ role: 'user', content: event.content }，`也就是之前 messages 里的一项，所有事件转完就拼成了完整的 messages。`turn_cancelled` 表示这一轮被取消了，直接截回这一轮的起点，效果和 3.2 节「取消的轮次不进历史」一样。
    
- **恢复会话**
    
    会话存下来之后，下次启动程序时，只要带上 sessionId，就能找到对应的本地文件，再用 6.2 的方式把历史 messages 恢复出来。
    
    **这里有一个坑：**如果用户是中途退出的，事件文件可能停在「模型要了工具，但工具结果还没落盘」的状态。服务端要求 `tool_calls` 和 `tool` 消息必须成对出现，不成对就直接报错。所以恢复时要先找出这个没跑完的轮次，追加一条 `turn_cancelled` 事件，读取会话时就会回退到这一轮的起点：
    
    ```tsx
    function findIncompleteRound(events: readonly SessionEvent[]): number | null {
      let roundStart = 0;
      let pending = new Set<string>();
    
      for (const [index, event] of events.entries()) {
        switch (event.type) {
          case 'user_message':
            if (pending.size > 0) return roundStart;
            roundStart = index;
            break;
    
          case 'assistant_message':
            if (pending.size > 0) return roundStart;
            pending = new Set(event.toolCalls.map((call) => call.id));
            break;
    
          case 'tool_result':
            if (!pending.delete(event.toolCallId)) return roundStart;
            break;
    
          case 'turn_cancelled':
            pending.clear();
            break;
    
          case 'max_rounds_reached':
            break;
        }
      }
    
      return pending.size > 0 ? roundStart : null;
    }
    ```
    
    思路是记账：assistant 提出了几个工具调用，就把它们的 id 记进 pending，每来一个 tool_result 就销掉一个。用 Set 而不是计数器，是因为模型一轮可能并行调多个工具，要按 id 精确销账。如果新的一轮开始了，账还没结清，或者来了一个没人声明过的 tool_result，就说明这一轮是坏的。roundStart 就是有问题的那一轮的起点，后面的事件都会被丢弃。
    

### 工具系统

- 之前工具是代码里写死的一个常量数组，到了生产环境问题就多了：有的工具依赖别的工具，可能出现循环依赖；调用时没有统一校验，参数也没检查；没有审批，模型想调什么就调什么。代码越来越难维护，出了问题也很难查。
- 解决办法是加中间层，分别是：
    - 插件容器：处理工具从哪来、依赖关系；
    - 注册表：管理工具并代理执行；
    - 审批阀门：工具需要审批时先停下来，等用户同意后再执行。

#### 插件容器

- **这一节解决什么问题**
    
    一进真实场景就暴露四个问题：
    
    1. **工具从哪来没有统一入口。** 内置的、MCP 接进来的、子 agent 提供的，来源会越来越多，全塞一个数组迟早乱。
    2. **工具之间有依赖。** 比如某个工具要先注册好环境检查；依赖成环了没人拦。
    3. **启动不校验。** 重名、缺依赖、参数形状写错，都要等模型真调到才炸——那时你看到的是一个 400 或一条莫名其妙的错误。
    4. **环境差异没法表达。** 想让某些工具只在特定环境下出现，数组里做不到。
    
    这里加的中间层是**插件容器：**工具不再由`tools.ts`直接定义，而是由**插件**在`setup`里注册进容器。容器负责：**按依赖排序、查循环、查重名、一次性装配。**
    
    ```tsx
    const sleepMs: Tool = {
      name: 'sleep_ms',
      description: '等待指定毫秒数后返回实际等待的毫秒数。用于观察多个工具是否并行执行',
      parameters: {
        type: 'object',
        properties: { ms: { type: 'number', description: '要等待的毫秒数' } },
        required: ['ms'],
      },
      run: async (args) => {
        const ms = Number(args['ms'] ?? 0);
        await new Promise((resolve) => setTimeout(resolve, ms));
        return String(ms);
      },
    };
    
    // setup 在初始化时调用，ctx 是插件容器提供的上下文，通过 ctx.registerTool 注册工具。
    export const builtinPlugins: Plugin[] = [
      {
        name: 'builtin.time',
        setup(ctx) {
          ctx.registerTool(getCurrentTime);
        },
      },
      {
        name: 'builtin.sleep',
        setup(ctx) {
          ctx.registerTool(sleepMs);
        },
      },
    ];
    ```
    
- **关键点**
    1. **装配失败要发生在启动，不是运行。** 出错代价从「跑到一半报 400、模型还被中途打断」变成「进程起不来，报一行明确的原因」。这是把问题左移最便宜的收益。
    2. **拓扑排序顺手就是环检测。** `visiting` 栈里出现重复名字 = 环，报错时把路径打全（`a -> b -> a`），比一句 "cyclic dependency" 好查得多。
    3. **重名必须报错，不能覆盖。** 后者覆盖前者是静默行为变化——模型照常调，结果换了实现，这种 bug 最难查。

#### 注册表：统一执行入口

- 注册表解决了模型调用工具时的问题，比如参数校验、工具名校验、执行超时。就是把工具的执行收进一个入口：`查工具 → 解析 JSON → 按 schema 校验 → 执行 → 失败一律返回字符串`
- 一共三道检查：工具名存不存在、参数是不是合法 JSON 且符合 schema、执行有没有超时。之前是直接调用 `tool.run`，现在包了一层代理，外部调用 `toolRegistry.execute`，内部再调工具的 run。核心代码：`byName.set(tool.name, tool);`
- 这里有个设计挺重要：所有错误都不往上抛，而是变成 `error: ...` 字符串返回给模型。工具名错了，还顺带告诉模型有哪些工具可用。因为抛出去整轮对话就断了，而返回给模型，它下一轮可以自己换个参数或者换个工具再试。
    
    ```tsx
    export function createToolRegistry(tools: readonly Tool[] = [], options: ToolRegistryOptions = {}): ToolRegistry {
      // ...
    
      const byName = new Map<string, Tool>();
      const register = (tool: Tool): (() => void) => {
        if (!NAME_PATTERN.test(tool.name)) {
          throw new ToolError('TOOL_NAME_INVALID', `invalid tool name: ${tool.name}`);
        }
        if (byName.has(tool.name)) {
          throw new ToolError('TOOL_DUPLICATE', `duplicate tool: ${tool.name}`);
        }
        byName.set(tool.name, tool);
        return () => { byName.delete(tool.name); };
      };
    
      // ...
    }
    ```
    

#### **审批阀门**

- 执行工具前，如果发现这个工具需要授权，就停下来，等用户同意后再继续执行。
- 上一节说了注册表有个代理执行方法 execute，审批就加在这里：先把工具名传给 `requiresApproval` 判断要不要审批，返回 true 就调用 `askSerially` 停下来等用户输入，否则直接执行。demo 里 `requiresApproval` 全部返回 true，所以所有工具都要审批。
    
    ```tsx
    async execute(name: string, rawArgs: string): Promise<string> {
      const tool = byName.get(name);
      // ...
      if (approval !== undefined && requiresApproval(name)) {
        // ...
        answer = await askSerially({ name, args: rawArgs });
        // ...
      }
      // ...
    }
    ```
    
    用户输入后，`askSerially` 返回一个结果，同意就继续往下执行，拒绝的话，给模型的工具结果就是一段被拒绝的原因。
    

#### **工具 pipeline**

- 为什么要引入管线：到这里，注册表的 execute 已经塞了一堆逻辑：查工具名、解析 JSON、校验参数、审批、超时。
- 再往里加东西就越来越难改了，所以引入管线：把一个大方法拆成多个步骤，按顺序放进一个数组里依次执行，任何一步不通过就中断。
    - 每个步骤读/写同一个 `ctx`，返回 `undefined` 表示放行；
    - 返回**字符串**表示整条链路立即结束，这个字符串直接作为工具结果交回模型；
    - 异常只留给「用户取消」这类必须让整轮作废的情况。
- 代码从一个巨型方法，变成了一个 `runPipeline` 调用：
    
    ```tsx
    const steps: ToolStep[] = [
      lookupStep(byName),
      parseStep(),
      validateStep(),
      approvalStep(approval, requiresApproval, askSerially),
      timeoutStep(timeoutMs),
    ];
    
    async execute(name: string, rawArgs: string, signal?: AbortSignal): Promise<string> {
      const ctx: ToolCallContext = {
        name,
        rawArgs,
        tool: undefined,
        parsed: undefined,
        args: undefined,
        signal: signal ?? new AbortController().signal,
        output: undefined,
      };
      return await runPipeline(steps, ctx);
    },
    ```
    

### **对外协议：HTTP + SSE 服务**

- 当前，agent 只能在命令行里用。要对外开放，就得把它封装成服务，能接收外部的任意指令。
- **核心是两件事：定义协议，改造输入输出通道**。协议定好了，外部才知道怎么调；输入输出通道抽出来，才能接不同的调用方。核心只对外给两样东西：**过程事件**（`TurnEvents`）和**结果状态**（`TurnOutcome`）。
    
    ```tsx
    src/agent.ts   核心：一轮的循环、模型、工具、历史、状态（无 IO）
    src/main.ts    驱动 1：REPL（readline、审批、Ctrl-C、命令）
    src/server.ts  驱动 2：HTTP + SSE（会话 id、流式事件、断连=取消）
    ```
    

image.png

### **上下文压缩**

- 模型的记忆就是每次把历史全量再发一遍，对话越长，每次请求的 token 就越多，迟早会超过上下文窗口。
- 上下文压缩的原理是：**设两个阈值，一个是触发压缩的 token 数，一个是保留预算。**
- **历史消息超过阈值时触发压缩，把前面的消息交给 llm 总结，用总结出来的那一条替换掉前面所有的消息。**
- **压缩的核心代码：**
    
    ```tsx
    async (messages, signal) => {
      const instruction: WireMessage = { role: 'user', content: COMPACTION_INSTRUCTION };
      // chat 就是一次普通的 llm 调用：messages 是全部历史，instruction 作为一条新的用户提问拼在最后，让 llm 来回答。
      const { text } = await chat(
        [...messages, instruction],
        signal,
        specs !== undefined && specs.length > 0 ? [...specs] : undefined,
        { onText: () => {}, onReasoning: () => {} },
      );
      return text;
    };
    ```
    
    `COMPACTION_INSTRUCTION` 是一段提示词，要求模型把前面所有消息总结一下，相当于「写给下一个 LLM 的交接摘要」。要特别注意，提示词里得写明不许调用任何工具，不写的话模型会顺手调个工具，摘要就成了空串。
    
- **Token估计规则**
    
    **中文一个字算 1 个 token，英文 4 个字符算 1 个 token，除不尽向上取整。**比如「现在几点？abc」是 5 个中文字符加 1 个，一共 6。
    
    - **压缩时要选一个区间。**
        - messages 第一个位置一定是 system prompt，所以区间从 1 开始，第 0 个保留。
        - 然后从后往前累加，直到超过保留预算为止，最近的这些消息保留原文不压缩，因为最近的消息最有价值。
        - 最后还有一步配对保护：如果切的位置把工具调用和工具结果拆开了，只有调用没有结果，或者只有结果没有调用，都是不符合预期的，需要继续往前挪。
    
    image.png
    
    触发压缩后，session 文件里会多一条 `"type":"compacted"` 的事件，表示发生了压缩，后面紧跟着的 assistant_message 是 llm 总结出来的内容。恢复会话的流程中，遇到 compacted 就把它之前的消息替换掉：
    
    ```tsx
    case 'compacted': {
      // ...
      out.splice(0, event.shadowedMessages, { role: 'user', content: event.content });
      // ...
    }
    ```
    
    这里的 out 是历史消息集合，不包含 system prompt，发请求前才会在第 0 个位置补上系统提示词。
    

### MCP 协议

- **基本原理：MCP 不是「更好的 tools」，是「让 tools 住在别的进程里」的标准**。
    
    MCP 是「工具服务端」的标准协议：客户端 spawn 一个服务端进程，用 **JSON-RPC over stdio**（一行一个 JSON）交换。**Tool 是「能力」，MCP 是「能力的传输协议」。**
    
    ```
    ┌─────────────────────────────────────────────┐
    │ 模型：只会说「我要调 mcp_demo_echo」          │
    ├─────────────────────────────────────────────┤
    │ harness / agent：决定要不要调、调几次         │
    ├─────────────────────────────────────────────┤
    │ ToolRegistry：查名、解析、校验、审批、超时 —— 网关 │
    ├───────────────┬─────────────────────────────┤
    │ 本地 Tool      │ MCP Tool                    │
    │ run() 直接执行  │ run() 发 JSON-RPC 到别的进程  │
    │ （同一份代码）  │ （协议 + 传输层）             │
    └───────────────┴─────────────────────────────┘
    ```
    
- 首先要声明一份 MCP 配置文件 mcp.json
    
    ```tsx
    {
      "mcpServers": {
        "demo": {
          "command": "node",
          "args": ["scripts/mcp-server.ts"],
          "toolCallTimeoutMs": 5000
        }
      }
    }
    ```
    
- 然后要有一个 MCP server。我自己写了一个，里面有三个工具，加上一个监听标准输入的循环，就是一个服务了：
    
    ```tsx
    const TOOLS = [
      {
        name: 'echo',
        description: '把 text 原样回声返回',
        inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
      },
      {
        name: 'boom',
        description: '总是失败，用来观察工具自报失败（isError）时模型看到什么',
        inputSchema: { type: 'object', properties: {} },
      },
      {
        name: 'slow',
        description: '先睡 ms 毫秒再返回，用来观察 MCP 自己的超时先于注册表超时',
        inputSchema: { type: 'object', properties: { ms: { type: 'number' } }, required: ['ms'] },
      },
    ];
    
    rl.on('line', (line: string) => {
      if (line.trim() === '') return;
    
      let msg: { id?: string | number; method?: string; params?: Record<string, unknown> };
      try {
        msg = JSON.parse(line) as typeof msg;
      } catch {
        return;
      }
    
      if (msg.method === 'initialize') {
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: '2025-06-18',
            capabilities: { tools: {} },
            serverInfo: { name: 'opencode2-demo-mcp', version: '0.0.1' },
            instructions: INSTRUCTIONS,
          },
        });
        return;
      }
    
      if (msg.method === 'notifications/cancelled') {
        const requestId = msg.params?.['requestId'];
        if (typeof requestId === 'string' || typeof requestId === 'number') {
          const timer = sleeping.get(requestId);
          if (timer !== undefined) clearTimeout(timer);
          sleeping.delete(requestId);
        }
        return;
      }
    
      if (msg.method === 'tools/list') {
        send({ jsonrpc: '2.0', id: msg.id, result: { tools: TOOLS } });
        return;
      }
    
      if (msg.method === 'tools/call') {
        const name = msg.params?.['name'];
        const args = msg.params?.['arguments'];
        const record = typeof args === 'object' && args !== null ? (args as Record<string, unknown>) : {};
    
        if (name === 'boom') {
          send({ jsonrpc: '2.0', id: msg.id, result: { isError: true, content: [{ type: 'text', text: 'boom failed on purpose' }] } });
          return;
        }
    
        if (name === 'slow') {
          const ms = Number(record['ms'] ?? 0);
          const id = msg.id;
          const timer = setTimeout(() => {
            sleeping.delete(id ?? '');
            send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: `slept ${ms}ms` }] } });
          }, ms);
          if (id !== undefined) sleeping.set(id, timer);
          return;
        }
    
        if (name === 'echo') {
          send({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: `echo:${String(record['text'] ?? '')}` }] } });
          return;
        }
    
        send({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: `unknown tool: ${String(name)}` } });
        return;
      }
    
      if (msg.id !== undefined) send({ jsonrpc: '2.0', id: msg.id, result: {} });
    });
    ```
    
    这个服务能处理 initialize、notifications/cancelled、tools/list、tools/call 四种请求，各自做不同的处理。服务写好后，客户端会起一个子进程运行它，之后就通过子进程的 stdin/stdout 跟它通信。
    
- 客户端建立MCP服务连接
    
    读取 mcp.json，遍历里面所有的 MCP 服务，挨个发起连接（创建客户端 Client，创建通道 StdioClientTransport，调用 `client.connect(transport)` 发起连接）
    
    ```tsx
    const client = new Client(
      { name: 'opencode2-mcp-client', version: '0.0.1' },
      { capabilities: {} },
    );
    
    const transport = new StdioClientTransport({
      command: config.command,
      ...(config.args === undefined ? {} : { args: config.args }),
      ...(config.env === undefined ? {} : { env: config.env }),
      ...(config.cwd === undefined ? {} : { cwd: config.cwd }),
    });
    
    await client.connect(transport);
    ```
    
    连接时会触发服务端的 initialize，返回服务的一些信息。工具的整体说明、调用注意事项这些，会放在 instructions 字段里返回，我们要把它塞进 system prompt。所以 codebuddy 这类工具会限制 MCP 的数量，其中一个原因就是每接一个 MCP，system prompt 就会被塞得更长。
    
    客户端通过 `client.listTools()` 拿到工具列表，也就是触发服务端 `msg.method === 'tools/list'` 那段逻辑（名字和代码里对不上，是因为 SDK 内部做了一层映射）。拿到的工具会注入到工具注册表里，这样 llm 就能看到这个 MCP 的所有工具了，而 MCP 服务级别的注意事项已经在 system prompt 里了。
    
    工具执行其实就是一层转发：客户端给每个 MCP 工具生成一个 run 方法，里面调用 `await client.callTool`，请求发到 MCP 服务，触发 `msg.method === 'tools/call'` 那段逻辑，结果再原样透传回来。列出的工具如下，带 mcp 前缀的就是 MCP 服务里的工具：
    
    > [tools] 5 个工具：get_current_time, sleep_ms, mcp__demo__echo, mcp__demo__boom, mcp__demo__slow
    > 
    
    最后，用 `client.close()` 关掉 MCP 服务。
    

### subagent：**父 agent 派生独立的子 agent**

- **原理：**
    
    可以把 subagent 当成一个工具，它的 run 方法里跑的是一个完整的 agent loop，loop 跑出来的结果作为工具返回值，放进 tool_result
    
    ```json
    {"ts":"2026-12-21T14:17:44.716Z","type":"user_message","content":"必须调用 subagent 工具，把任务「只回答数字：1+1 等于几」委派出去，然后把子 agent 的结果原样告诉我。"}
    {"ts":"2026-12-21T14:17:45.830Z","type":"assistant_message","content":"","toolCalls":[{"id":"chatcmpl-tool-85922b3d506cea02","type":"function","function":{"name":"subagent","arguments":"{\"description\": \"计算 1+1\", \"prompt\": \"只回答数字：1+1 等于几\"}"}}]}
    {"ts":"2026-12-21T14:17:46.897Z","type":"tool_result","toolCallId":"chatcmpl-tool-85922b3d506cea02","name":"subagent","output":"2"}
    {"ts":"2026-12-21T14:17:47.722Z","type":"assistant_message","content":"2","toolCalls":[]}
    ```
    
    从主 agent 的 session 里看，subagent 就是一次普通的工具调用：调用 subagent，拿到结果 2，然后回答。子 agent 内部转了几轮、调了什么工具，主 agent 完全看不到，这正是 subagent 的意义，把一块独立的工作放到别的上下文里做，不占主对话的上下文。
    
- **创建 subagent 工具：**
    
    ```tsx
    function createSubagentTool(options: SubagentOptions): Tool {
      // ...
      return {
        name: SUBAGENT_TOOL_NAME,
        description:
          '把一个自包含的任务委派给子 agent（一个在自己上下文里工作的独立 agent），'
          + '用于卸载聚焦、独立的工作 —— 调研、范围明确的实现、分析 —— 让它不占用当前对话的上下文。'
          + '子 agent 只返回最终结果，不返回中间步骤；它看不到当前对话的历史，所以 prompt 必须包含它需要的全部信息。',
        parameters: {
          type: 'object',
          properties: {
            description: { type: 'string', description: '被委派任务的简短描述（3-5 个词），只用于终端留痕' },
            prompt: {
              type: 'string',
              description: '交给子 agent 的完整、自包含的任务。它不共享当前对话的上下文，所以要写清它需要的全部信息。',
            },
          },
          required: ['description', 'prompt'],
        },
        timeoutMs,
    
        run: async (args, signal): Promise<ToolOutput> => {
          // ...
          const childRegistry = createToolRegistry(childTools, { timeoutMs: options.registry.timeoutMs });
    
          const result = await runAgentLoop({
            session,
            systemPrompt: childSystemPrompt,
            signal,
            registry: childRegistry,
            maxRounds,
            sink: SWALLOW_SINK,
          });
          // ...
        },
      };
    }
    ```
    
    工具创建好后注入到注册表里，模型就能用 subagent 了。从代码里能看出来，它的核心还是 `runAgentLoop`，子 agent 有自己的 session、自己的系统提示词、自己的工具注册表。description 里特意强调了「它看不到当前对话的历史」，因为子 agent 是从零开始的，主 agent 不把信息写全，它就只能瞎猜。
    
- **关键点：**
    - **子 agent 的「隔离」靠 session，不靠进程。** 它和父跑在同一个进程，但事件日志是分开的文件。好处是上下文隔离、审计可追；代价是它崩了会拖累父进程——真要硬隔离，子 agent 应该跑在独立进程或容器里，那就是另一种架构了。
    - **超时预算必须能覆盖。** 注册表默认 5 秒，子 agent 跑一分钟就被掐死。所以 `Tool.timeoutMs` 加了进来，`spawn_subagent` 声明 120 秒，`timeoutStep` 优先用工具自带的。