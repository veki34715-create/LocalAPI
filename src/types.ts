export interface Target {
  baseUrl: string;
  model: string;
  credentialEnv?: string;
}
export interface KeyRecord {
  id: string;
  label: string;
  digest: string;
}
export interface Limits {
  bodyBytes: number;
  messageCount: number;
  messageChars: number;
  maxTokens: number;
  concurrency: number;
  queueDepth: number;
  timeoutMs: number;
  streamBytes: number;
  requestsPerMinute: number;
  keyRequestsPerMinute: number;
}
export interface Config {
  host: string;
  port: number;
  allowedHosts: string[];
  allowedOrigins: string[];
  aliases: Record<string, Target>;
  keys: KeyRecord[];
  limits: Limits;
}
export class GatewayError extends Error {
  constructor(
    public readonly code: string,
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "GatewayError";
  }
}
export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}
export interface ChatInput {
  messages: ChatMessage[];
  stream: boolean;
  max_tokens?: number;
  temperature?: number;
}
export interface ChatResult {
  content: string;
  finishReason: "stop" | "length" | "content_filter";
  usage?: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
  };
}
export interface StreamPart {
  content?: string;
  role?: "assistant";
  finishReason?: ChatResult["finishReason"];
}
