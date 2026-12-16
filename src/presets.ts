import { discoverModels } from "./adapter.js";
export interface Preset {
  id: string;
  name: string;
  baseUrl: string | undefined;
}
export const presets: Preset[] = [
  { id: "ollama", name: "Ollama", baseUrl: "http://127.0.0.1:11434/v1" },
  { id: "lmstudio", name: "LM Studio", baseUrl: "http://127.0.0.1:1234/v1" },
  { id: "llamacpp", name: "llama.cpp", baseUrl: "http://127.0.0.1:8080/v1" },
  { id: "vllm", name: "vLLM", baseUrl: "http://127.0.0.1:8000/v1" },
  {
    id: "custom",
    name: "Custom OpenAI-compatible endpoint",
    baseUrl: undefined,
  },
];
export async function detectPresets(): Promise<Preset[]> {
  const detected = await Promise.all(
    presets.map(async (preset) => {
      if (!preset.baseUrl) return null;
      try {
        await discoverModels(
          { baseUrl: preset.baseUrl, model: "" },
          AbortSignal.timeout(900),
        );
        return preset;
      } catch {
        return null;
      }
    }),
  );
  return detected.filter((preset): preset is Preset => preset !== null);
}
