import { loadEnvFile } from "node:process";

// 必须在读取 process.env 之前执行；.env 不存在就跳过，用真实环境变量
try {
  loadEnvFile();
} catch {
  // 没有 .env 文件，不算错误
}
export const CFG = {
  baseUrl: process.env.OPENAI_BASE_URL ?? "https://api.deepseek.com/v1",
  apiKey: process.env.OPENAI_API_KEY ?? "",
  model: process.env.OPENAI_MODEL ?? "deepseek-chat",
};

export const SYSTEM_PROMPT = "You are a helpful assistant.";