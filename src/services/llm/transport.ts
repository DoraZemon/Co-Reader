import type { ApiProfile, ApiProtocol, RequestUsage } from "../../types";
import { createAbortController, createTextDecoder, getFetch, getMainWindow } from "../../utils/runtime";

type Connection = Pick<ApiProfile, "apiKey" | "baseUrl">;

/** Accept a host, versioned base, or complete Chat / Responses / models endpoint. */
export function apiUrl(baseUrl: string, path: string): string {
  const raw = baseUrl.trim();
  if (!raw) return "";
  const [address, ...params] = raw.split("#", 1)[0].split("?");
  const query = params.join("?");
  const root = address.replace(/\/+$/, "");
  const prefix = root.replace(/\/(chat\/completions|responses|models)$/i, "");
  const version = prefix === root && !/\/(v\d+|openai|v1beta|beta)$/i.test(root) ? "/v1" : "";
  return prefix + version + "/" + path + (query ? (path.includes("?") ? "&" : "?") + query : "");
}

export function completionUrl(baseUrl: string, protocol?: ApiProtocol): string {
  return apiUrl(baseUrl, protocol === "responses" ? "responses" : "chat/completions");
}

export function extractUsage(raw: any): RequestUsage | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const count = (value: unknown) => Math.max(0, Number(value) || 0);
  const promptTokens = count(raw.prompt_tokens ?? raw.input_tokens);
  const completionTokens = count(raw.completion_tokens ?? raw.output_tokens);
  const totalTokens = count(raw.total_tokens ?? promptTokens + completionTokens);
  const cached =
    raw.prompt_tokens_details?.cached_tokens ??
    raw.input_tokens_details?.cached_tokens ??
    raw.prompt_cache_hit_tokens ??
    raw.cached_tokens;
  const reasoning =
    raw.output_tokens_details?.reasoning_tokens ?? raw.completion_tokens_details?.reasoning_tokens;
  if (!promptTokens && !completionTokens && !totalTokens) return;
  return {
    promptTokens,
    completionTokens,
    totalTokens,
    cachedTokens: cached == null ? undefined : count(cached),
    reasoningTokens: reasoning == null ? undefined : count(reasoning),
  };
}

export function errorText(error: unknown, profile: Connection): string {
  const message = error instanceof Error ? error.message : String(error);
  const key = profile.apiKey.trim();
  return (key ? message.split(key).join("[已隐藏]") : message)
    .replace(/([?&](?:key|api[_-]?key|access_token|token|signature)=)[^&\s#]+/gi, "$1[已隐藏]")
    .replace(/Bearer\s+\S+/gi, "Bearer [已隐藏]")
    .slice(0, 500);
}

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

/** Abort on inactivity, including before headers. No implicit retry of billable requests. */
export async function apiRequest<T>(
  profile: Connection,
  path: string,
  init: { method: string; body?: string | FormData; signal?: AbortSignal },
  consume: (response: Response, activity: () => void) => Promise<T>,
): Promise<T> {
  if (init.signal?.aborted) throw new Error("已取消请求");
  const url = apiUrl(profile.baseUrl, path);
  if (!/^https?:\/\/[^/?#\s]+/i.test(url)) throw new Error("请填写 HTTP 或 HTTPS API 地址。");
  const headers: Record<string, string> = {};
  if (typeof init.body === "string") headers["Content-Type"] = "application/json";
  if (profile.apiKey.trim()) headers.Authorization = "Bearer " + profile.apiKey.trim();
  const abort = createAbortController();
  const win = getMainWindow();
  const cancel = () => abort.abort();
  let timeout: number | undefined;
  let expired = false;
  const activity = () => {
    win.clearTimeout(timeout);
    timeout = win.setTimeout(() => {
      expired = true;
      cancel();
    }, 180000);
  };
  init.signal?.addEventListener("abort", cancel, { once: true });
  try {
    activity();
    const response = await getFetch()(url, {
      method: init.method,
      body: init.body,
      headers,
      signal: abort.signal,
      credentials: "omit",
      redirect: "error",
    });
    activity();
    if (!response.ok) {
      const raw = await response.text().catch(() => "");
      let detail = raw || response.statusText;
      try {
        detail = JSON.parse(raw)?.error?.message || detail;
      } catch {
        /* plain error */
      }
      const hint =
        response.status === 404 && path === "responses"
          ? "请检查接口地址或切回 Chat Completions。"
          : [400, 422].includes(response.status)
            ? "请核对模型支持的工具和回答设置。"
            : "";
      throw new ApiError(
        response.status,
        path + " 请求失败 (" + response.status + ") " + hint + " " + errorText(detail, profile),
      );
    }
    return await consume(response, activity);
  } catch (error) {
    if (expired) throw new Error("接口连续 180 秒无响应，已停止请求。");
    if (init.signal?.aborted) throw new Error("已取消请求");
    if (error instanceof ApiError) throw error;
    throw new Error(errorText(error, profile));
  } finally {
    win.clearTimeout(timeout);
    init.signal?.removeEventListener("abort", cancel);
  }
}

/** Handles arbitrary UTF-8 boundaries, CRLF, comments, and SSE event names.
 * A complete single-line JSON frame is also accepted without a blank separator.
 */
export async function readEvents(
  response: Response,
  activity: () => void,
  receive: (data: any, event: string) => boolean | void,
): Promise<boolean> {
  if (!response.body) throw new Error("响应体为空，无法读取流式输出");
  const reader = response.body.getReader() as ReadableStreamDefaultReader<Uint8Array>;
  const decoder = createTextDecoder();
  let buffer = "";
  let event = "";
  let data = "";
  const consumeLine = (line: string) => {
    if (!line.trim()) {
      if (data) throw new Error("API 流式事件不是有效的 JSON。");
      event = "";
      return;
    }
    line = line.trimStart();
    if (line.startsWith("event:")) event = line.slice(6).trim();
    if (!line.startsWith("data:")) return;
    data += line.slice(5).trimStart();
    if (!data) return;
    if (data.trim() === "[DONE]") return true;
    let parsed;
    try {
      parsed = JSON.parse(data);
    } catch {
      if (data.length > 8_000_000) throw new Error("无法解析超长流式事件。");
      data += "\n";
      return;
    }
    data = "";
    if (parsed?.error || parsed?.type === "error" || event === "error") {
      throw new Error(parsed?.error?.message ?? parsed?.message ?? "流式 API 返回错误");
    }
    const stop = receive(parsed, event);
    event = "";
    return stop;
  };
  try {
    for (;;) {
      const { done, value } = await reader.read();
      activity();
      buffer += decoder.decode(value, { stream: !done });
      const lines = buffer.split(/\r?\n/);
      buffer = done ? "" : (lines.pop() ?? "");
      for (const line of lines) if (consumeLine(line)) return true;
      if (done) {
        if (data) throw new Error("API 流式输出意外中断。");
        return false;
      }
    }
  } finally {
    void reader.cancel().catch(() => {});
  }
}
