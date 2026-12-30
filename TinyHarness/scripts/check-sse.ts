import { parseSse } from "../src/sse.ts";

const text = 'data: {"choices":[{"delta":{"content":"你好"}}]}\n\ndata: [DONE]\n\n';
const bytes = new TextEncoder().encode(text);

// 40 正好落在“你”的 3 个字节中间，模拟网络分片
const cut = 40;

const stream = new ReadableStream<Uint8Array>({
  start(controller) {
    controller.enqueue(bytes.slice(0, cut));
    controller.enqueue(bytes.slice(cut));
    controller.close();
  },
});

for await (const event of parseSse(stream)) {
  console.log(JSON.stringify(event));
}