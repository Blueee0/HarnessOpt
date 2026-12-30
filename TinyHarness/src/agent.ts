import { SYSTEM_PROMPT } from "./config.ts";
import { streamChat } from "./llm.ts";
import type { Approver, ToolRegistry } from "./registry.ts";
import { appendEvent, loadEvents, toMessages } from "./session.ts";
import type { Session } from "./session.ts";
import type { ToolSchema } from "./tools.ts";
import type { ToolCall, WireMessage } from "./types.ts";
import { maybeCompact } from "./compact.ts";
import type { CompactInfo } from "./compact.ts";

export const MAX_STEPS = 8;

// 一轮对话对外发出的「事件」：谁展示、展示成什么样，由调用方决定
export interface TurnEvents {
    onStep(step: number): void;
    onReasoning(delta: string): void;
    onText(delta: string): void;
    onToolCall(name: string, args: string): void;
    onToolResult(output: string): void;
    onCompact?(info: CompactInfo): void;
}

export type TurnStatus = "done" | "empty" | "capped" | "cancelled" | "failed";

export interface TurnOutcome {
    status: TurnStatus;
    reply: string;
    message?: string;
}

export interface TurnInput {
    session: Session;
    input: string;
    registry: ToolRegistry;
    schemas: ToolSchema[];
    signal: AbortSignal;
    approver?: Approver;
    events: TurnEvents;
}

interface PendingCall {
    id: string;
    name: string;
    args: string;
}

interface StepResult {
    reply: string;
    reasoning: string;
    calls: PendingCall[];
}

// 跑「一次模型」：流式收回正文/推理/工具调用，顺便把增量发给事件
async function runModelStep(
    messages: WireMessage[],
    signal: AbortSignal,
    schemas: ToolSchema[],
    events: TurnEvents,
): Promise<StepResult> {
    let reply = "";
    let reasoning = "";
    const pending = new Map<number, PendingCall>();

    for await (const chunk of streamChat(messages, signal, schemas)) {
        const delta = chunk.choices[0]?.delta;

        if (delta?.reasoning_content) {
            reasoning += delta.reasoning_content;
            events.onReasoning(delta.reasoning_content);
        }
        if (delta?.content) {
            reply += delta.content;
            events.onText(delta.content);
        }

        for (const frag of delta?.tool_calls ?? []) {
            const cur = pending.get(frag.index) ?? { id: "", name: "", args: "" };
            if (frag.id !== undefined) cur.id = frag.id;
            if (frag.function?.name !== undefined) cur.name += frag.function.name;
            if (frag.function?.arguments !== undefined) cur.args += frag.function.arguments;
            pending.set(frag.index, cur);
        }
    }

    const calls = [...pending.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([, call]) => call);

    return { reply, reasoning, calls };
}

// 跑「一整轮」：历史写事件、循环、工具执行、提交，全在这里
export async function runTurn(turn: TurnInput): Promise<TurnOutcome> {
    const { session, input, registry, schemas, signal, approver, events } = turn;
    let turnOpened = false;

    try {
        appendEvent(session, { type: "turn_started" });
        turnOpened = true;
        appendEvent(session, { type: "user_message", content: input });

        for (let step = 1; step <= MAX_STEPS; step += 1) {
            events.onStep(step);

            const messages: WireMessage[] = [
                { role: "system", content: SYSTEM_PROMPT },
                ...toMessages(loadEvents(session)),
            ];

            const result = await runModelStep(messages, signal, schemas, events);

            if (result.calls.length === 0) {
                if (result.reply === "") {
                    appendEvent(session, { type: "turn_cancelled" });
                    return { status: "empty", reply: "" };
                }
                appendEvent(session, {
                type: "assistant_message",
                content: result.reply,
                reasoning: result.reasoning === "" ? undefined : result.reasoning,
                toolCalls: [],
                });

                // 一轮成功后再看要不要压缩；压缩失败不影响这一轮的结果
                const info = await maybeCompact(session, { signal }).catch(() => null);
                if (info !== null && info.compacted) events.onCompact?.(info);

                return { status: "done", reply: result.reply };
            }

            const toolCalls: ToolCall[] = result.calls.map((call) => ({
                id: call.id,
                type: "function",
                function: { name: call.name, arguments: call.args === "" ? "{}" : call.args },
            }));

            appendEvent(session, {
                type: "assistant_message",
                content: result.reply,
                reasoning: result.reasoning === "" ? undefined : result.reasoning,
                toolCalls,
            });

            for (const call of result.calls) {
                events.onToolCall(call.name, call.args);
                const output = await registry.execute(call.name, call.args, { signal, approver });
                events.onToolResult(output);
                appendEvent(session, { type: "tool_result", toolCallId: call.id, name: call.name, output });
            }

            if (step === MAX_STEPS) {
                appendEvent(session, { type: "max_rounds_reached" });
                return { status: "capped", reply: "" };
            }
        }

        return { status: "failed", reply: "", message: "步数循环异常结束" };
    } catch (error) {
        if (turnOpened) appendEvent(session, { type: "turn_cancelled" });
        const err = error as Error;
        if (err.name === "AbortError") return { status: "cancelled", reply: "" };
        return { status: "failed", reply: "", message: err.message };
    }
}