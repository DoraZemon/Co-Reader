import { config } from "../../package.json";
import type { ApiProfile, PluginSettings } from "../types";

const PREFIX = config.prefsPrefix;
const listeners = new Set<() => void>();

export function onSettingsChange(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export const DEFAULT_SYSTEM_PROMPT = `你是 Co-Reader，一个集成在 Zotero 中的论文与技术文档 AI 伴读助手。
请遵循以下原则：
1. 回答要准确、清晰、结构化，并尽量标注所依据的页码（例如 [P.3]）。
2. 如果已启用 PDF 查阅工具，遇到用户提到原文细节、公式、图表或跨页内容时，主动调用 search_pdf / read_pdf_page / render_pdf_region 核对原文，不要凭空臆测。
3. 使用标准 LaTeX 表达数学公式：行内用 $...$，独立公式块用 $$...$$。
4. 默认使用与用户提问相同的语言回答。`;

function getRawPref<T>(key: string, fallback: T): T {
  try {
    const val = Zotero.Prefs.get(`${PREFIX}.${key}`, true);
    if (val === undefined || val === null) {
      return fallback;
    }
    return val as T;
  } catch {
    return fallback;
  }
}

function setRawPref(key: string, value: string | number | boolean): void {
  Zotero.Prefs.set(`${PREFIX}.${key}`, value, true);
}

export function loadSettings(): PluginSettings {
  let profiles: ApiProfile[] = [];
  const rawProfiles = getRawPref<string>("profiles", "[]");
  try {
    const parsed = JSON.parse(rawProfiles);
    if (Array.isArray(parsed)) {
      profiles = parsed.filter(
        (p): p is ApiProfile =>
          Boolean(p && typeof p.id === "string" && typeof p.baseUrl === "string"),
      ).map(p => ({
        ...p,
        name: typeof p.name === "string" ? p.name : p.id,
        apiKey: typeof p.apiKey === "string" ? p.apiKey : "",
        models: Array.isArray(p.models) ? p.models.filter(model => typeof model === "string" && model.trim()) : [],
        protocol: p.protocol === "responses" ? "responses" : "chat",
      }));
    }
  } catch {
    profiles = [];
  }

  const activeProfileId = getRawPref<string>(
    "activeProfileId",
    profiles[0]?.id ?? "",
  );
  const activeProfile =
    profiles.find((p) => p.id === activeProfileId) ?? profiles[0];
  const activeModel = getRawPref<string>(
    "activeModel",
    activeProfile?.models?.[0] ?? "",
  );

  return {
    profiles,
    activeProfileId: activeProfile?.id ?? "",
    activeModel: activeProfile?.models.includes(activeModel) ? activeModel : activeProfile?.models[0] ?? "",
    defaultContextBudget: Math.max(
      4000,
      Number(getRawPref<number>("defaultContextBudget", 32000)) || 32000,
    ),
    allowPdfRead: Boolean(getRawPref<boolean>("allowPdfRead", true)),
    allowPdfScreenshot: Boolean(getRawPref<boolean>("allowPdfScreenshot", true)),
    autoPinOnSend: Boolean(getRawPref<boolean>("autoPinOnSend", true)),
    systemPrompt:
      getRawPref<string>("systemPrompt", "").trim() || DEFAULT_SYSTEM_PROMPT,
  };
}

export function saveSettings(partial: Partial<PluginSettings>): PluginSettings {
  const current = loadSettings();
  const next: PluginSettings = {
    ...current,
    ...partial,
  };
  if (partial.profiles !== undefined) {
    setRawPref("profiles", JSON.stringify(next.profiles));
  }
  if (partial.activeProfileId !== undefined) {
    setRawPref("activeProfileId", next.activeProfileId);
  }
  if (partial.activeModel !== undefined) {
    setRawPref("activeModel", next.activeModel);
  }
  if (partial.defaultContextBudget !== undefined) {
    setRawPref("defaultContextBudget", Math.max(4000, next.defaultContextBudget));
  }
  if (partial.allowPdfRead !== undefined) {
    setRawPref("allowPdfRead", next.allowPdfRead);
  }
  if (partial.allowPdfScreenshot !== undefined) {
    setRawPref("allowPdfScreenshot", next.allowPdfScreenshot);
  }
  if (partial.autoPinOnSend !== undefined) {
    setRawPref("autoPinOnSend", next.autoPinOnSend);
  }
  if (partial.systemPrompt !== undefined) {
    setRawPref("systemPrompt", next.systemPrompt);
  }
  for (const listener of listeners) listener();
  return loadSettings();
}

export function getActiveProfileAndModel(): {
  profile: ApiProfile | null;
  model: string;
} {
  const settings = loadSettings();
  const profile =
    settings.profiles.find((p) => p.id === settings.activeProfileId) ??
    settings.profiles[0] ??
    null;
  const model = settings.activeModel || profile?.models?.[0] || "";
  return { profile, model };
}
