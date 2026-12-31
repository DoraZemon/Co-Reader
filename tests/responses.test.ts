import { afterEach, describe, expect, it, vi } from "vitest";
import { createEmptySession } from "../src/services/storage";
import {
  complete,
  chatPayload,
  testProfileConnection,
  fetchProfileModels,
} from "../src/services/llm/openaiClient";
import { parseResponse, responsesPayload } from "../src/services/llm/responses";
import { apiUrl, completionUrl, extractUsage } from "../src/services/llm/transport";
import { buildPdfToolDefinitions, runAgentTurn } from "../src/services/llm/agentLoop";
import { buildMessagesForSession } from "../src/services/llm/contextManager";
import {
  allowedDomains,
  modelOptions,
  resolveOptions,
  vectorIds,
} from "../src/services/llm/modelOptions";
import { answerMarkdown, webSource } from "../src/services/llm/citations";
import { renderMarkdownWithMath } from "../src/utils/markdown";
import { sessionMarkdown } from "../src/services/zoteroNote";
import type { ApiProfile, ChatTurn, ModelOptions, OpenAIChatMessage } from "../src/types";

const profile: ApiProfile = {
  id: "p",
  name: "Test",
  apiKey: "sample-key",
  models: ["m"],
  baseUrl: "https://mock.invalid/openai/v1/chat/completions",
  protocol: "responses",
};
const chat = { ...profile, protocol: undefined };
const request = {
  profile,
  model: "m",
  messages: [{ role: "user", content: "测试" }] as OpenAIChatMessage[],
};
const question: ChatTurn = { role: "user", content: "测试", id: "q", createdAt: 1 };
const note = (text: string, annotations: unknown[] = []) => ({
  type: "message",
  role: "assistant",
  content: [{ type: "output_text", text, annotations }],
});
const fn = (id = "1", name = "read_pdf_page", args = '{"page":1}') => ({
  type: "function_call",
  name,
  id: "internal_" + id,
  call_id: "call_" + id,
  arguments: args,
});
const answer = (content = "ok") => ({ status: "completed", output: [note(content)] });
const api = (...responses: Response[]) => {
  const mock = vi.fn(async (_url: string, _init: RequestInit) => {
    const response = responses.shift();
    if (!response) throw Error("unexpected request");
    return response;
  });
  vi.stubGlobal("fetch", mock);
  return mock;
};
function sse(...frames: object[]) {
  return new Response(
    frames.map((frame) => "data: " + JSON.stringify(frame) + "\n\n").join("") + "data: [DONE]\n\n",
    { headers: { "Content-Type": "text/event-stream" } },
  );
}
function agent(options: ModelOptions = {}, p = profile) {
  const session = createEmptySession("paper");
  session.turns.push({ ...question });
  Object.assign(modelOptions(session, p, "m"), options);
  const pdfRuntime = {
    allowPdfRead: true,
    allowPdfScreenshot: true,
    searchPdf: vi.fn(async () => ({ text: "search" })),
    readPdfPage: vi.fn(async () => ({ pageNumber: 1, text: "PDF evidence" })),
    renderPdfRegion: vi.fn(async () => ({ text: "figure", imageDataUrl: "data:image/png;base64,AAAA" })),
  };
  return { session, profile: p, model: "m", systemPrompt: "test", pdfRuntime };
}
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("protocol and provider boundaries", () => {
  it("preserves route prefixes, full endpoints and gateway queries", () => {
    expect(completionUrl(" https://api.test/v1/chat/completions/?api-version=1?2 ", "responses")).toBe(
      "https://api.test/v1/responses?api-version=1?2",
    );
    expect(completionUrl("https://api.test/responses", "chat")).toBe(
      "https://api.test/chat/completions",
    );
    expect(apiUrl("https://api.test/v4/responses", "models")).toBe("https://api.test/v4/models");
    expect(apiUrl("https://api.test?version=3", "vector_stores?limit=100")).toBe(
      "https://api.test/v1/vector_stores?limit=100&version=3",
    );
    expect(completionUrl("https://api.test", "responses")).toBe("https://api.test/v1/responses");
  });
  it("uses Chat with no extra tools or knobs for all existing profiles", async () => {
    const mock = api(Response.json({ choices: [{ message: { content: "chat" } }] }));
    expect((await complete({ ...request, profile: chat })).content).toBe("chat");
    expect(mock.mock.calls[0][0]).toBe(chat.baseUrl);
    expect(JSON.parse(String(mock.mock.calls[0][1].body))).toEqual({
      model: "m",
      stream: true,
      stream_options: { include_usage: true },
      messages: request.messages,
    });
  });
  it("tests connectivity on the selected protocol with no search and fetches models independently", async () => {
    const mock = api(
      Response.json(answer()),
      Response.json({ data: [{ id: "m" }, { id: "n" }, { id: "m" }] }),
    );
    expect((await testProfileConnection(profile, "m")).ok).toBe(true);
    expect((await fetchProfileModels(profile)).models).toEqual(["m", "n"]);
    expect(mock.mock.calls.map((call) => call[0])).toEqual([
      "https://mock.invalid/openai/v1/responses",
      "https://mock.invalid/openai/v1/models",
    ]);
    expect(JSON.parse(String(mock.mock.calls[0][1].body))).not.toHaveProperty("tools");
  });
  it("copies old generation preferences once, never tool permissions across models, profiles or accounts", () => {
    const session = createEmptySession("p");
    session.generation = { temperature: 0, limit: 123 };
    const own = modelOptions(session, profile, "m");
    Object.assign(own, { web: "web_search", files: true, storeIds: "vs_private", temperature: 1 });
    expect(modelOptions(session, profile, "m")).toBe(own);
    for (const other of [
      modelOptions(session, profile, "m2"),
      modelOptions(session, { ...profile, id: "q" }, "m"),
      modelOptions(session, { ...profile, scopeId: "new" }, "m"),
    ]) {
      expect(other).toEqual({ temperature: 0, limit: 123 });
    }
    expect(resolveOptions(profile, { protocol: "chat" }).protocol).toBe("chat");
    expect(resolveOptions(chat, {}).protocol).toBe("chat");
    expect(JSON.stringify(session)).not.toContain("sample-key");
  });
  it("emits only explicitly selected Chat extensions", () => {
    const options: ModelOptions = {
      thinking: "qwen-on",
      thinkingBudget: 123,
      chatSearch: "dashscope",
      web: "web_search",
      files: true,
      storeIds: "vs_private",
      mode: "stream",
    };
    const body = chatPayload({ ...request, generation: options });
    expect(body).toMatchObject({
      enable_thinking: true,
      thinking_budget: 123,
      enable_search: true,
      search_options: { enable_source: true },
    });
    expect(body).not.toHaveProperty("tools");
    expect(body).not.toHaveProperty("stream_options");
    expect(
      chatPayload({
        ...request,
        generation: { thinking: "disabled", chatSearch: "openai", searchContext: "high" },
      }),
    ).toMatchObject({
      thinking: { type: "disabled" },
      web_search_options: { search_context_size: "high" },
    });
    expect(
      chatPayload({ ...request, generation: { thinking: "qwen-off", thinkingBudget: 2 } }),
    ).not.toHaveProperty("thinking_budget");
    expect(
      responsesPayload({ ...request, generation: { thinking: "enabled", chatSearch: "dashscope" } }),
    ).not.toHaveProperty("thinking");
  });
  it("never silently retries an incompatible provider, and removes credentials from errors", async () => {
    const mock = api(
      Response.json(
        { error: { message: "sample-key Bearer another-secret unsupported" } },
        { status: 404 },
      ),
    );
    await expect(complete(request)).rejects.toThrow(/404.*Chat Completions.*已隐藏.*unsupported/);
    expect(mock).toHaveBeenCalledTimes(1);
    expect(mock.mock.calls[0][1]).toMatchObject({
      redirect: "error",
      credentials: "omit",
      headers: { Authorization: "Bearer sample-key" },
    });
  });
  it("handles cancellation and an inactive connection without retries", async () => {
    vi.useFakeTimers();
    const mock = vi.fn(
      async (_url: string, init: RequestInit) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(Error("aborted")));
        }),
    );
    vi.stubGlobal("fetch", mock);
    const controller = new AbortController();
    const pending = complete({ ...request, signal: controller.signal });
    controller.abort();
    await expect(pending).rejects.toThrow("已取消");
    await expect(complete({ ...request, signal: controller.signal })).rejects.toThrow("已取消");
    const timeout = expect(complete(request)).rejects.toThrow("180 秒");
    await vi.advanceTimersByTimeAsync(180001);
    await timeout;
    expect(mock).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });
});
describe("Responses request mapping", () => {
  it("maps images, flat PDF functions, reasoning, hosted search and optional limits", () => {
    const tools = buildPdfToolDefinitions({ allowPdfRead: true, allowPdfScreenshot: false });
    const body = responsesPayload({
      ...request,
      tools,
      temperature: 0,
      generation: {
        mode: "json",
        effort: "xhigh",
        limitField: "max_tokens",
        limit: 1234,
        verbosity: "low",
        web: "web_search",
        domains: "Nature.com, arxiv.org，nature.com",
        searchContext: "medium",
        cacheOnly: true,
        files: true,
        storeIds: "vs_1 vs_2 vs_1",
        maxResults: 8,
        hostedLimit: 4,
        searchPolicy: "file",
      },
      messages: [
        { role: "system", content: "system" },
        {
          role: "user",
          content: [
            { type: "text", text: "see" },
            { type: "image_url", image_url: { url: "data:image/png;base64,AA==" } },
          ],
        },
      ],
    });
    expect(body).toMatchObject({
      store: false,
      stream: false,
      temperature: 0,
      max_output_tokens: 1234,
      reasoning: { effort: "xhigh" },
      text: { verbosity: "low" },
      input: [
        { role: "system", content: "system" },
        {
          role: "user",
          content: [
            { type: "input_text", text: "see" },
            { type: "input_image", image_url: "data:image/png;base64,AA==", detail: "auto" },
          ],
        },
      ],
      max_tool_calls: 4,
      tool_choice: { type: "file_search" },
    });
    expect(body.tools[0]).toMatchObject({ type: "function", name: "search_pdf", strict: false });
    expect(body.tools.slice(-2)).toEqual([
      {
        type: "web_search",
        filters: { allowed_domains: ["nature.com", "arxiv.org"] },
        search_context_size: "medium",
        external_web_access: false,
      },
      { type: "file_search", vector_store_ids: ["vs_1", "vs_2"], max_num_results: 8 },
    ]);
    expect(body.include).toEqual([
      "reasoning.encrypted_content",
      "web_search_call.action.sources",
      "file_search_call.results",
    ]);
    for (const field of [
      "stream_options",
      "messages",
      "max_tokens",
      "reasoning_effort",
      "previous_response_id",
    ])
      expect(body).not.toHaveProperty(field);
  });
  it("supports preview search without incompatible fields", () => {
    const body = responsesPayload({
      ...request,
      generation: { web: "web_search_preview", domains: "bad://domain", cacheOnly: true },
    });
    expect(body.tools).toEqual([{ type: "web_search_preview" }]);
    expect(body).not.toHaveProperty("include");
  });
  it("rejects invalid parameters before making any billable request or summary", async () => {
    const mock = api();
    for (const value of [
      "https://example.org",
      "*.test.org",
      "a..org",
      "x.com/page",
      "a:80",
      Array.from({ length: 101 }, (_, i) => i + ".test").join(","),
    ])
      expect(() => allowedDomains(value)).toThrow();
    for (const value of ["", "store", "vs_", "vs_1/../../", "file-1"])
      expect(() => vectorIds(value)).toThrow();
    const params = agent({ files: true, storeIds: "vs_ok", maxResults: 51 });
    params.session.contextBudget = 4000;
    params.session.turns = Array.from({ length: 9 }, () => ({ ...question, content: "X".repeat(2000) }));
    await expect(runAgentTurn(params)).rejects.toThrow("1 到 50");
    expect(mock).not.toHaveBeenCalled();
  });
});
describe("Responses event stream and public output", () => {
  it("reassembles UTF-8, CRLF, multiline payloads, event names and terminal-only usage", async () => {
    const stream = [
      ":ping",
      "event: response.web_search_call.searching",
      "data: {}",
      "",
      "event: response.file_search_call.in_progress",
      "data: {}",
      "",
      'data: {"type":"response.output_text.delta",',
      'data: "delta":"结论🔍"}',
      "",
      'data: {"type":"response.output_text.annotation.added","annotation":{"type":"url_citation","url":"https://example.com","end_index":3}}',
      "",
      'data: {"type":"response.completed","response":{"usage":{"input_tokens":20,"output_tokens":7,"input_tokens_details":{"cached_tokens":10},"output_tokens_details":{"reasoning_tokens":4}}}}',
      "",
      "",
    ].join("\r\n");
    const cancel = vi.fn();
    api(
      new Response(
        new ReadableStream({
          start(c) {
            for (const b of new TextEncoder().encode(stream)) c.enqueue(Uint8Array.of(b));
          },
          cancel,
        }),
      ),
    );
    const onTextDelta = vi.fn(),
      onStatusChange = vi.fn();
    const result = await complete({ ...request, onTextDelta, onStatusChange });
    expect(result.content).toBe("结论🔍");
    expect(result.sources).toEqual([
      { kind: "web", url: "https://example.com/", title: "example.com", offsets: [4] },
    ]);
    expect(result.usage).toEqual({
      promptTokens: 20,
      completionTokens: 7,
      cachedTokens: 10,
      reasoningTokens: 4,
      totalTokens: 27,
    });
    expect(onTextDelta).toHaveBeenCalledExactlyOnceWith("结论🔍");
    expect(onStatusChange).toHaveBeenCalledTimes(2);
    expect(cancel).toHaveBeenCalled();
  });
  it("uses authoritative final output instead of duplicating provisional deltas", async () => {
    api(
      sse(
        { type: "response.output_text.delta", delta: "early" },
        { type: "response.output_item.done", output_index: 0, item: note("early") },
        { type: "response.completed", response: answer("final") },
      ),
    );
    expect((await complete(request)).content).toBe("final");
  });
  it("supports interleaved function deltas and output_item.done without terminal output", async () => {
    api(
      sse(
        {
          type: "response.output_item.added",
          output_index: 1,
          item: { ...fn("b"), status: "in_progress", arguments: "" },
        },
        { type: "response.function_call_arguments.delta", output_index: 1, delta: '{"page":' },
        { type: "response.output_item.done", output_index: 0, item: fn("a") },
        { type: "response.function_call_arguments.done", output_index: 1, arguments: '{"page":2}' },
        { type: "response.completed", response: { status: "completed", output: [] } },
      ),
    );
    expect((await complete(request)).toolCalls).toEqual([
      { id: "call_a", name: "read_pdf_page", argumentsJson: '{"page":1}' },
      { id: "call_b", name: "read_pdf_page", argumentsJson: '{"page":2}' },
    ]);
  });
  it("does not execute a partial or interrupted tool call, even if the call looks valid", async () => {
    const params = agent();
    api(
      sse({ type: "response.output_item.done", output_index: 0, item: fn() }),
      sse({
        type: "response.incomplete",
        response: { incomplete_details: { reason: "max_output_tokens" }, output: [fn()] },
      }),
      sse({ type: "response.failed", response: { error: { message: "provider failed" } } }),
      new Response('data: {"type":"response.completed"'),
    );
    for (const expected of ["未收到完成", "输出额度耗尽", "provider failed", "意外中断"]) {
      await expect(runAgentTurn(params)).rejects.toThrow(expected);
    }
    expect(params.pdfRuntime.readPdfPage).not.toHaveBeenCalled();
  });
  it("surfaces refusals and incomplete text, rejects failed responses and duplicate calls", () => {
    const refusal = parseResponse({
      output: [
        { type: "reasoning", summary: [{ text: "secret" }] },
        { type: "message", content: [{ type: "refusal", refusal: "cannot" }] },
      ],
    });
    expect(refusal.content).toBe("cannot");
    expect(JSON.stringify(refusal)).not.toContain("secret");
    expect(
      parseResponse({
        ...answer("partial"),
        status: "incomplete",
        incomplete_details: { reason: "max_output_tokens" },
      }).finishReason,
    ).toBe("length");
    expect(() => parseResponse({ output: [fn(), fn()] })).toThrow("重复");
    expect(() => parseResponse({ status: "failed", error: { message: "invalid" } })).toThrow("invalid");
    expect(() =>
      parseResponse({ status: "incomplete", incomplete_details: { reason: "content_filter" } }),
    ).toThrow("content_filter");
    expect(() => parseResponse({ output: [{ ...fn(), call_id: null }] })).toThrow("不完整");
  });
  it("combines hosted search, ordered tool continuation, screenshots and accounting without persisting opaque state", async () => {
    const params = agent({ web: "web_search", files: true, storeIds: "vs_test", searchPolicy: "web" });
    const opaque = { type: "reasoning", encrypted_content: "opaque-secret", id: "r", summary: [] };
    const web = {
      type: "web_search_call",
      status: "completed",
      action: {
        type: "search",
        queries: ["review"],
        sources: [{ url: "https://source.test/p" }, { url: "javascript:bad" }],
      },
    };
    const files = {
      type: "file_search_call",
      status: "completed",
      queries: ["claim"],
      results: [{ file_id: "file-1", filename: "report.pdf", text: "a private excerpt" }],
    };
    const ordered = [opaque, web, files, fn(), fn("2", "render_pdf_region")];
    const output = [
      note("核对", [{ type: "file_citation", index: 2, file_id: "file-1", filename: "report.pdf" }]),
      note("来源", [
        { type: "url_citation", url: "https://source.test/p", title: "Study", end_index: 2 },
      ]),
    ];
    const usage = { input_tokens: 10, output_tokens: 5, output_tokens_details: { reasoning_tokens: 3 } };
    const mock = api(
      sse({ type: "response.completed", response: { output: ordered, usage } }),
      Response.json({ output, usage }),
    );
    const result = await runAgentTurn(params);
    const [first, next] = mock.mock.calls.map((c) => JSON.parse(String(c[1].body)));
    expect(first.tool_choice).toEqual({ type: "web_search" });
    expect(next.tool_choice).toBeUndefined();
    expect(next.input.slice(2, 7)).toEqual(ordered);
    expect(next.input.slice(7, 9)).toEqual([
      { type: "function_call_output", call_id: "call_1", output: "PDF evidence" },
      { type: "function_call_output", call_id: "call_2", output: "figure" },
    ]);
    expect(next.input[9].content[2].type).toBe("input_image");
    expect(result.toolCalls.map((t) => t.origin ?? "pdf")).toEqual(["web", "file", "pdf", "pdf"]);
    expect(result.toolCalls[0].sources).toHaveLength(1);
    expect(result.aggregatedUsage).toMatchObject({ totalTokens: 30, reasoningTokens: 6 });
    expect(result.sources?.map((s) => s.offsets)).toEqual([[2], [6]]);
    expect(result.finalText).toBe("核对\n\n来源");
    expect(JSON.stringify([params.session, result])).not.toContain("opaque-secret");
    params.session.turns.push({
      ...question,
      id: "a",
      role: "assistant",
      toolCalls: result.toolCalls,
      content: result.finalText,
    });
    const history = JSON.stringify(buildMessagesForSession(params));
    expect(history).not.toContain("a private excerpt");
    expect(history).not.toContain("web_search");
    expect(history).toContain("read_pdf_page");
  });
  it("supports hosted tools without PDF permissions and warns about a missing required call", async () => {
    const params = agent({ web: "web_search", searchPolicy: "web" });
    params.pdfRuntime.allowPdfRead = false;
    const mock = api(Response.json(answer()));
    const result = await runAgentTurn(params);
    expect(JSON.parse(String(mock.mock.calls[0][1].body)).tools).toEqual([{ type: "web_search" }]);
    expect(result.finalText).toContain("无法确认");
    expect(mock).toHaveBeenCalledTimes(1);
  });
  it("compacts using the selected protocol, excludes hosted and local tools and counts summary usage", async () => {
    const params = agent(
      { protocol: "responses", web: "web_search", files: true, storeIds: "vs_ok", effort: "high" },
      chat,
    );
    params.session.contextBudget = 4000;
    params.session.turns = Array.from({ length: 9 }, (_, i) => ({
      ...question,
      content: "旧".repeat(1000),
      id: String(i),
    }));
    const mock = api(
      ...["summary", "result"].map((s) =>
        Response.json({ ...answer(s), usage: { input_tokens: 4, output_tokens: 2 } }),
      ),
    );
    const res = await runAgentTurn(params);
    expect(res).toMatchObject({
      didSummarize: true,
      requestCount: 2,
      usageReportedCount: 2,
      aggregatedUsage: { totalTokens: 12 },
    });
    expect(mock.mock.calls.every(([url]) => url.endsWith("/responses"))).toBe(true);
    const summary = JSON.parse(String(mock.mock.calls[0][1].body));
    expect(summary).not.toHaveProperty("tools");
    expect(summary).not.toHaveProperty("reasoning");
    expect(params.session.summary).toBe("summary");
  });
});
describe("tool safety and Chat follow-ups", () => {
  it("refuses unadvertised calls before invoking any PDF method", async () => {
    const params = agent({ pdfTools: "off" });
    api(Response.json({ output: [fn()] }));
    await expect(runAgentTurn(params)).rejects.toThrow("未启用");
    expect(params.pdfRuntime.readPdfPage).not.toHaveBeenCalled();
  });
  it("rejects unknown functions, invalid arguments and screenshots in text-only mode", async () => {
    const params = agent({ pdfTools: "text" });
    api(
      Response.json({
        output: [
          fn("a", "read_pdf_page", "{"),
          fn("b", "read_pdf_page", '{"page":-2}'),
          fn("c", "render_pdf_region"),
          fn("d", "delete_files"),
        ],
      }),
      Response.json(answer()),
    );
    const result = await runAgentTurn(params);
    expect(result.toolCalls.every((t) => t.resultText.includes("工具执行失败"))).toBe(true);
    expect(params.pdfRuntime.readPdfPage).not.toHaveBeenCalled();
    expect(params.pdfRuntime.renderPdfRegion).not.toHaveBeenCalled();
  });
  it("caps equivalent repeated calls and omits both hosted and local tools from the final request", async () => {
    const params = agent({ web: "web_search" });
    const mock = api(
      ...['{"page":1}', '{"region":"full","page":"1"}', '{"page":1,"offset":0}'].map((args, i) =>
        Response.json({ output: [fn(String(i), "read_pdf_page", args)] }),
      ),
      Response.json(answer()),
    );
    await runAgentTurn(params);
    expect(params.pdfRuntime.readPdfPage).toHaveBeenCalledTimes(2);
    expect(JSON.parse(String(mock.mock.calls[3][1].body))).not.toHaveProperty("tools");
  });
  it("keeps hosted search snippets out of recall_tool_history", async () => {
    const params = agent();
    params.session.turns.unshift({
      ...question,
      role: "assistant",
      toolCalls: [
        {
          id: "t",
          createdAt: 1,
          origin: "file",
          resultText: "sensitive hits",
          name: "file_search",
          argumentsJson: "[]",
        },
      ],
    });
    const mock = api(
      Response.json({ output: [fn("a", "recall_tool_history", "{}")] }),
      Response.json(answer()),
    );
    await runAgentTurn(params);
    expect(mock.mock.calls[1][1].body).not.toContain("sensitive hits");
  });
  it("preserves reasoning in memory only for a matching model and profile", async () => {
    const deep = { ...chat, presetId: "deepseek" };
    const params = agent({}, deep);
    const mock = api(
      ...Array.from({ length: 5 }, () =>
        Response.json({
          choices: [{ message: { content: "result", reasoning_content: "private field" } }],
        }),
      ),
    );
    const first = await runAgentTurn(params);
    params.session.turns.push(
      { ...question, role: "assistant", id: "a", content: first.finalText },
      { ...question, id: "q2" },
    );
    expect(JSON.stringify([params.session, first])).not.toContain("private field");
    await runAgentTurn(params);
    await runAgentTurn({ ...params, model: "other" });
    await runAgentTurn({ ...params, profile: { ...deep, scopeId: "other" } });
    await runAgentTurn({ ...params, session: JSON.parse(JSON.stringify(params.session)) });
    expect(mock.mock.calls[1][1].body).toContain("private field");
    for (const call of mock.mock.calls.slice(2)) {
      expect(call[1].body).not.toContain("private field");
      expect(call[1].body).toContain("历史助手回答");
    }
  });
  it("stops incomplete Chat calls and preserves SSE Chat annotations and source metadata", async () => {
    const tool = { index: 0, id: "k", function: { name: "read_pdf_page", arguments: '{"page":1}' } };
    const frame = { choices: [{ delta: { tool_calls: [tool] } }] };
    const params = agent({}, chat);
    api(
      new Response("data: " + JSON.stringify(frame) + "\n\n"),
      sse({ choices: [{ ...frame.choices[0], finish_reason: "length" }] }),
      sse({
        search_info: { search_results: [{ url: "https://example.org", title: "Article" }] },
        choices: [
          {
            delta: {
              content: "abc",
              annotations: [
                { type: "url_citation", url_citation: { url: "https://example.org", end_index: 3 } },
              ],
            },
          },
        ],
      }),
    );
    await expect(runAgentTurn(params)).rejects.toThrow("意外中断");
    await expect(runAgentTurn(params)).rejects.toThrow("未完成工具调用");
    expect(params.pdfRuntime.readPdfPage).not.toHaveBeenCalled();
    const result = await runAgentTurn(params);
    expect(result.sources).toEqual([
      { kind: "web", title: "Article", url: "https://example.org/", offsets: [3] },
    ]);
    expect(
      extractUsage({
        prompt_tokens: 5,
        prompt_cache_hit_tokens: 3,
        completion_tokens: 2,
        completion_tokens_details: { reasoning_tokens: 1 },
      }),
    ).toMatchObject({ cachedTokens: 3, reasoningTokens: 1, totalTokens: 7 });
  });
});

describe("source display and export", () => {
  it("accepts only web links without credentials and escapes annotation titles", () => {
    for (const url of [
      "javascript:alert(1)",
      "data:,hi",
      "file:///tmp/doc",
      "chrome://zotero",
      "https://me:pass@x.test",
      "https://x.test\nbad",
    ])
      expect(webSource(url)).toBeNull();
    const sources = [
      {
        type: "url_citation",
        url: "https://example.org/a(b)",
        title: "[P.88] <b>Title</b>](https://bad.invalid)",
        end_index: 2,
      },
      { type: "url_citation", url: "https://example.org/a(b)", end_index: 2 },
      { type: "url_citation", url: "javascript:bad", end_index: 0 },
    ];
    const parsed = parseResponse({ output: [note("中文 [P.9]", sources)] });
    expect(parsed.sources).toHaveLength(1);
    const markdown = answerMarkdown(parsed);
    expect(markdown).toContain("中文 [↗ 1]");
    const html = renderMarkdownWithMath(markdown);
    expect(html.match(/href="https:\/\/example.org/g)).toHaveLength(2);
    expect(html.match(/data-page=/g)).toHaveLength(1);
    expect(html).not.toContain('href="https://bad.invalid');
    expect(html).not.toContain("<b>");
  });
  it("avoids inserting duplicate inline links or altering code, and keeps references in Markdown", () => {
    const inline = "[source](https://example.com/a)";
    const body = inline + " " + String.fromCharCode(96) + "literal" + String.fromCharCode(96);
    const parsed = parseResponse({
      output: [
        note(body, [
          {
            type: "url_citation",
            url: "https://example.com/a",
            title: "Study",
            start_index: 0,
            end_index: inline.length,
          },
          { type: "file_citation", file_id: "file-3", filename: "paper.pdf", index: inline.length + 3 },
        ]),
      ],
    });
    const session = createEmptySession("p");
    session.turns.push({ ...question, role: "assistant", content: body, sources: parsed.sources });
    const markdown = sessionMarkdown(session, { isPDFAttachment: () => true } as any);
    expect(markdown).toContain(body);
    expect(markdown).toContain("文件 · paper.pdf");
    expect(markdown).toContain("[Study]");
    expect(markdown).not.toContain("↗");
  });
});
describe("provider-specific Chat tool state", () => {
  it("merges explicit OpenRouter controls with PDF functions, with no cross-protocol fields", () => {
    const body = chatPayload({
      ...request,
      profile: chat,
      tools: buildPdfToolDefinitions({ allowPdfRead: true, allowPdfScreenshot: false }),
      generation: {
        chatSearch: "openrouter",
        domains: "arxiv.org",
        searchContext: "low",
        thinking: "openrouter",
        effort: "high",
      },
    });
    expect(body.tools).toContainEqual({
      type: "openrouter:web_search",
      parameters: { allowed_domains: ["arxiv.org"], search_context_size: "low" },
    });
    expect(body.tools).toHaveLength(4);
    expect(body.reasoning).toEqual({ effort: "high" });
    expect(body).not.toHaveProperty("reasoning_effort");
    expect(body).not.toHaveProperty("web_search_options");
  });
  it("uses Zhipu native search with PDF tools disabled and links search results", async () => {
    const mock = api(
      Response.json({
        web_search: [{ title: "文献", link: "https://example.org/a" }, { link: "data:,bad" }],
        choices: [{ message: { content: "回答" } }],
      }),
    );
    const result = await runAgentTurn(agent({ pdfTools: "off", chatSearch: "zhipu" }, chat));
    expect(JSON.parse(String(mock.mock.calls[0][1].body)).tools).toEqual([
      {
        type: "web_search",
        web_search: { enable: true, search_result: true, search_engine: "search_pro" },
      },
    ]);
    expect(result.sources).toEqual([{ kind: "web", url: "https://example.org/a", title: "文献" }]);
    expect(result.toolCalls[0].origin).toBe("web");
  });
  it("replays a Gemini tool signature and split reasoning details without copying them to conversation logs", async () => {
    const params = agent({}, chat);
    const signature = { google: { thought_signature: "private-signature" } };
    const detail = { type: "reasoning.text", index: 0, id: "abc", text: "internal-" };
    const mock = api(
      sse(
        { choices: [{ delta: { reasoning_details: [detail] } }] },
        {
          choices: [
            {
              delta: {
                reasoning_details: [{ ...detail, text: "details" }],
                tool_calls: [
                  {
                    index: 0,
                    id: "a",
                    function: { name: "read_pdf_page", arguments: '{"page":' },
                    extra_content: signature,
                  },
                ],
              },
            },
          ],
        },
        {
          choices: [
            {
              delta: { tool_calls: [{ index: 0, function: { arguments: "1}" } }] },
              finish_reason: "tool_calls",
            },
          ],
        },
      ),
      Response.json({ choices: [{ message: { content: "done" } }] }),
    );
    const result = await runAgentTurn(params);
    const continued = JSON.parse(String(mock.mock.calls[1][1].body));
    expect(continued.messages[2].tool_calls[0].extra_content).toEqual(signature);
    expect(continued.messages[2].reasoning_details).toEqual([{ ...detail, text: "internal-details" }]);
    expect(JSON.stringify([result, params.session])).not.toMatch(/private-signature|internal-details/);
  });
});
it("exports earlier citations without moving their offsets into the final answer", async () => {
  const url = "https://example.org/citation";
  const citation = { type: "url_citation", title: "Methods", url, end_index: 1 };
  api(
    Response.json({
      output: [
        note("early", [
          citation,
          { type: "file_citation", file_id: "file-2", filename: "article.pdf", index: 2 },
        ]),
        fn(),
      ],
    }),
    Response.json({ output: [note("result", [{ ...citation, end_index: 6 }])] }),
  );
  const params = agent({ files: true, storeIds: "vs_source", web: "web_search" });
  const result = await runAgentTurn(params);
  expect(result.sources).toEqual([
    { kind: "web", title: "Methods", url, offsets: [6] },
    { kind: "file", fileId: "file-2", title: "article.pdf" },
  ]);
  params.session.turns.push({
    ...question,
    id: "a",
    role: "assistant",
    content: result.finalText,
    sources: result.sources,
  });
  const md = sessionMarkdown(params.session, {} as Zotero.Item);
  expect(md).toContain("result [↗ 1]");
  expect(md).toContain("article.pdf");
  expect(md).not.toContain("early");
  expect(md).not.toContain("【文件");
});
it("never migrates externally supplied tool permissions in old generation settings", () => {
  const session = createEmptySession("p");
  session.generation = {
    limit: 1200,
    web: "web_search",
    files: true,
    storeIds: "vs_other",
  } as ModelOptions;
  expect(modelOptions(session, profile, "m")).toEqual({ limit: 1200 });
});
it("redacts URL credentials from provider errors and rejects invalid event indexes", async () => {
  api(
    Response.json(
      { error: { message: "https://example.org?key=sensitive&access_token=secret" } },
      { status: 400 },
    ),
    sse(
      { type: "response.output_text.delta", content_index: -1, delta: "bad" },
      { type: "response.completed", response: answer() },
    ),
  );
  await expect(complete(request)).rejects.toThrow(/key=\[已隐藏\]&access_token=\[已隐藏\]/);
  await expect(complete(request)).rejects.toThrow("内容序号无效");
});
