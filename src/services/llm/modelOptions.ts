import type { ApiProfile, ChatSession, ModelOptions } from "../../types";

export function profileScope(profile: ApiProfile): string {
  return profile.scopeId ?? profile.id;
}

/** A model's permissions never follow a different account, provider or conversation. */
export function modelOptions(session: ChatSession, profile: ApiProfile, model: string): ModelOptions {
  const scope = profileScope(profile);
  const entries = (session.modelOptions ??= []);
  const saved = entries.find((entry) => entry.scope === scope && entry.model === model);
  if (saved) return saved.options;
  const options: ModelOptions = {};
  // Old sessions only carry generation parameters. New permissions are opt-in.
  for (const key of ["mode", "effort", "limit", "limitField", "temperature", "toolLimit"] as const) {
    const value = session.generation?.[key];
    if (value !== undefined) Object.assign(options, { [key]: value });
  }
  entries.push({ scope, model, options });
  return options;
}

export function resolveOptions(profile: ApiProfile, options: ModelOptions): ModelOptions {
  return { ...options, protocol: options.protocol ?? profile.protocol ?? "chat" };
}

export function splitList(value = ""): string[] {
  return [...new Set(value.split(/[\s,，;；]+/).filter(Boolean))];
}

export function vectorIds(value?: string): string[] {
  const ids = splitList(value);
  if (!ids.length || ids.some((id) => !/^vs[_-][a-zA-Z0-9_-]+$/.test(id))) {
    throw new Error("请先选择向量库、填写有效的 vs_… ID，或为当前 PDF 建立索引。");
  }
  return ids;
}

export function allowedDomains(value?: string): string[] {
  const domains = splitList(value?.toLowerCase());
  const label = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
  if (
    domains.length > 100 ||
    domains.some(
      (domain) =>
        domain.length > 253 ||
        !domain.includes(".") ||
        !domain.split(".").every((part) => label.test(part)),
    )
  ) {
    throw new Error("限定网站请填纯域名（如 arxiv.org），用逗号分隔，最多 100 个。");
  }
  return domains;
}

export function validateOptions(options: ModelOptions) {
  if (options.protocol !== "responses" && options.chatSearch === "openrouter")
    allowedDomains(options.domains);
  if (options.protocol !== "responses") return;
  if (options.web === "web_search") allowedDomains(options.domains);
  if (options.files) {
    vectorIds(options.storeIds);
    if (
      options.maxResults !== undefined &&
      (!Number.isInteger(options.maxResults) || options.maxResults < 1 || options.maxResults > 50)
    ) {
      throw new Error("文件检索结果数应在 1 到 50 之间。");
    }
  }
}

export function searchEnabled(options: ModelOptions): boolean {
  return options.protocol === "responses"
    ? Boolean(options.web || options.files)
    : Boolean(options.chatSearch);
}
