export type PresetCategory = "international" | "china" | "aggregator_local";

export interface ProviderPreset {
  id: string;
  name: string;
  category: PresetCategory;
  description: string;
  baseUrl: string;
  defaultModels: string[];
  requiresApiKey: boolean;
  keyPlaceholder?: string;
}

export const PRESET_CATEGORIES: Array<{
  id: "all" | PresetCategory;
  label: string;
}> = [
  { id: "all", label: "全部平台" },
  { id: "international", label: "国际主流" },
  { id: "china", label: "国内平台" },
  { id: "aggregator_local", label: "聚合与本地" },
];

export const PROVIDER_PRESETS: ProviderPreset[] = [
  {
    id: "openai",
    name: "OpenAI",
    category: "international",
    description: "GPT-4o / o3-mini 官方接口，支持多模态看图",
    baseUrl: "https://api.openai.com/v1",
    defaultModels: ["gpt-4o", "gpt-4o-mini", "o3-mini"],
    requiresApiKey: true,
    keyPlaceholder: "sk-...",
  },
  {
    id: "gemini",
    name: "Google Gemini",
    category: "international",
    description: "Gemini OpenAI 兼容接口，长上下文与视觉能力强",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
    defaultModels: ["gemini-2.5-pro", "gemini-2.5-flash"],
    requiresApiKey: true,
    keyPlaceholder: "AIza...",
  },
  {
    id: "deepseek",
    name: "DeepSeek",
    category: "china",
    description: "DeepSeek-V3 / R1 官方接口，性价比高且支持缓存命中",
    baseUrl: "https://api.deepseek.com/v1",
    defaultModels: ["deepseek-chat", "deepseek-reasoner"],
    requiresApiKey: true,
    keyPlaceholder: "sk-...",
  },
  {
    id: "siliconflow",
    name: "硅基流动 SiliconFlow",
    category: "china",
    description: "一站式开源模型平台，支持 DeepSeek / Qwen-VL 等",
    baseUrl: "https://api.siliconflow.cn/v1",
    defaultModels: [
      "deepseek-ai/DeepSeek-V3",
      "deepseek-ai/DeepSeek-R1",
      "Qwen/Qwen2.5-VL-72B-Instruct",
    ],
    requiresApiKey: true,
    keyPlaceholder: "sk-...",
  },
  {
    id: "dashscope",
    name: "通义千问 DashScope",
    category: "china",
    description: "阿里云百炼 OpenAI 兼容接口，支持 Qwen-Max / VL",
    baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    defaultModels: ["qwen-plus", "qwen-max", "qwen-vl-max"],
    requiresApiKey: true,
    keyPlaceholder: "sk-...",
  },
  {
    id: "zhipu",
    name: "智谱清言 BigModel",
    category: "china",
    description: "GLM-4 / GLM-4V 系列模型接口",
    baseUrl: "https://open.bigmodel.cn/api/paas/v4",
    defaultModels: ["glm-4-plus", "glm-4v-plus", "glm-4-flash"],
    requiresApiKey: true,
    keyPlaceholder: "API Key",
  },
  {
    id: "moonshot",
    name: "月之暗面 Moonshot / Kimi",
    category: "china",
    description: "支持超长学术论文上下文窗口",
    baseUrl: "https://api.moonshot.cn/v1",
    defaultModels: ["moonshot-v1-32k", "moonshot-v1-128k"],
    requiresApiKey: true,
    keyPlaceholder: "sk-...",
  },
  {
    id: "ark",
    name: "火山方舟 Ark",
    category: "china",
    description: "字节跳动火山引擎模型接口（需填写接入点或模型 ID）",
    baseUrl: "https://ark.cn-beijing.volces.com/api/v3",
    defaultModels: ["doubao-1-5-pro-32k-250115"],
    requiresApiKey: true,
    keyPlaceholder: "API Key",
  },
  {
    id: "openrouter",
    name: "OpenRouter",
    category: "aggregator_local",
    description: "统一聚合 Claude / GPT / Gemini / DeepSeek 等多模型",
    baseUrl: "https://openrouter.ai/api/v1",
    defaultModels: [
      "anthropic/claude-sonnet-4",
      "openai/gpt-4o",
      "google/gemini-2.5-pro",
    ],
    requiresApiKey: true,
    keyPlaceholder: "sk-or-v1-...",
  },
  {
    id: "ollama",
    name: "本地 Ollama",
    category: "aggregator_local",
    description: "本地离线模型服务，默认无需 API Key",
    baseUrl: "http://127.0.0.1:11434/v1",
    defaultModels: ["qwen2.5:14b", "llama3.2-vision"],
    requiresApiKey: false,
    keyPlaceholder: "本地服务可留空",
  },
  {
    id: "custom",
    name: "自定义 OpenAI 兼容",
    category: "aggregator_local",
    description: "任意中转站、OneAPI / NewAPI、vLLM 或私有部署接口",
    baseUrl: "https://api.openai.com/v1",
    defaultModels: ["gpt-4o-mini"],
    requiresApiKey: true,
    keyPlaceholder: "sk-...",
  },
];

export function findPresetById(id?: string): ProviderPreset | undefined {
  if (!id) return undefined;
  return PROVIDER_PRESETS.find((p) => p.id === id);
}

export function inferPresetFromBaseUrl(baseUrl: string): ProviderPreset | undefined {
  const lower = baseUrl.trim().toLowerCase();
  if (!lower) return undefined;
  if (lower.includes("api.openai.com")) return findPresetById("openai");
  if (lower.includes("generativelanguage.googleapis.com")) return findPresetById("gemini");
  if (lower.includes("api.deepseek.com")) return findPresetById("deepseek");
  if (lower.includes("siliconflow")) return findPresetById("siliconflow");
  if (lower.includes("dashscope.aliyuncs.com")) return findPresetById("dashscope");
  if (lower.includes("bigmodel.cn")) return findPresetById("zhipu");
  if (lower.includes("moonshot.cn")) return findPresetById("moonshot");
  if (lower.includes("volces.com")) return findPresetById("ark");
  if (lower.includes("openrouter.ai")) return findPresetById("openrouter");
  if (lower.includes("11434")) return findPresetById("ollama");
  return findPresetById("custom");
}
