export interface SseEvent {
  event?: string;
  data: string;
}

export async function* parseSse(
  body: ReadableStream<Uint8Array>,
): AsyncGenerator<SseEvent> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      // stream: true —— 让解码器保留“半个汉字”的字节，等下一片再拼
      buffer += decoder.decode(value, { stream: true });

      // 事件之间是空行（\n\n 或 \r\n\r\n）
      let sep = buffer.match(/\r?\n\r?\n/);
      while (sep !== null && sep.index !== undefined) {
        const raw = buffer.slice(0, sep.index);
        buffer = buffer.slice(sep.index + sep[0].length);

        const event = parseBlock(raw);
        if (event !== null) yield event;

        sep = buffer.match(/\r?\n\r?\n/);
      }
    }

    // 流结束时把解码器和 buffer 里剩下的冲出来
    buffer += decoder.decode();
    const event = parseBlock(buffer);
    if (event !== null) yield event;
  } finally {
    reader.releaseLock();
  }
}

function parseBlock(raw: string): SseEvent | null {
  const dataLines: string[] = [];
  let event: string | undefined;

  for (const line of raw.split(/\r?\n/)) {
    if (line === "" || line.startsWith(":")) continue; // 空行、注释/心跳

    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1); // "data: xxx" 冒号后有一个空格

    if (field === "data") dataLines.push(value);
    else if (field === "event") event = value;
  }

  if (dataLines.length === 0) return null;
  return event === undefined
    ? { data: dataLines.join("\n") }
    : { data: dataLines.join("\n"), event };
}