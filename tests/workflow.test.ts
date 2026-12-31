import { afterEach, expect, it, vi } from "vitest";
import { streamChatCompletion } from "../src/services/llm/openaiClient";
import { runAgentTurn } from "../src/services/llm/agentLoop";
import { createEmptySession, LocalDocumentStorage } from "../src/services/storage";
import { getActiveReaderByAttachmentKey } from "../src/reader/pdfBridge";
import { renderMarkdownWithMath } from "../src/utils/markdown";
import { sessionMarkdown } from "../src/services/zoteroNote";

afterEach(() => vi.unstubAllGlobals());
const profile = { id:"1", name:"Mock", apiKey:"", models:["mock"], baseUrl:"https://example.invalid/v1" };
const request = { profile, model:"mock", messages:[] };

it("passes explicit model options and omits stream-only fields for plain JSON", async () => {
  const fetch = vi.fn(async () => Response.json({choices:[{message:{content:"ok"}}]}));
  vi.stubGlobal("fetch", fetch);
  const result = await streamChatCompletion({ ...request, temperature:0,
    generation:{mode:"json", limitField:"max_tokens", limit:4000, effort:"high"} });
  expect(result.content).toBe("ok");
  expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual({
    messages:[], model:"mock", stream:false, reasoning_effort:"high", temperature:0, max_tokens:4000
  });
});

it("assembles split UTF-8 and stops at DONE without waiting for EOF", async () => {
  const bytes = new TextEncoder().encode('data: {"choices":[{"delta":{"content":"中文"}}]}\r\n\r\ndata: [DONE]\n');
  const cancel = vi.fn();
  vi.stubGlobal("fetch", async () => new Response(new ReadableStream({
    start(controller) {
      for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
    }, cancel,
  })));
  expect((await streamChatCompletion(request)).content).toBe("中文");
  expect(cancel).toHaveBeenCalled();
});

it("surfaces provider errors and empty streams", async () => {
  vi.stubGlobal("fetch", vi.fn()
    .mockResolvedValueOnce(new Response('data: {"error":{"message":"bad model"}}\n'))
    .mockResolvedValueOnce(new Response('data: [DONE]\n')));
  await expect(streamChatCompletion(request)).rejects.toThrow("bad model");
  await expect(streamChatCompletion(request)).rejects.toThrow("没有收到回答");
});

it("enforces the selected tool limit and keeps reasoning only in this tool round", async () => {
  const session = createEmptySession("paper");
  session.generation = { toolLimit:1 };
  const searchPdf = vi.fn(async () => ({text:"found"}));
  let round = 0;
  const result = await runAgentTurn({...request, systemPrompt:"test",session,
    pdfRuntime:{allowPdfRead:true,allowPdfScreenshot:false,searchPdf,
      renderPdfRegion:vi.fn(), readPdfPage:vi.fn()},
    completionFn:async ({messages,tools})=>{
      if (++round === 1) return {content:"", reasoning:"scratch", finishReason:"tool_calls",
        toolCalls:["a","b"].map(id=>({id,name:"search_pdf",argumentsJson:'{"query":"test"}'}))};
      expect(tools).toBeUndefined();
      expect(messages[1].reasoning_content).toBe("scratch");
      return {content:"done",finishReason:"length",toolCalls:[]};
    }});
  expect(result.finalText).toContain("达到上限");
  expect(searchPdf).toHaveBeenCalledTimes(1);
  expect(JSON.stringify([session,result])).not.toContain("scratch");
});

it("does not fall back to a selected sibling PDF", () => {
  const reader = {itemID:5};
  vi.stubGlobal("Zotero",{getMainWindow:()=>({Zotero_Tabs:{selectedID:"tab"}}),
    Reader:{_readers:[reader],getByTabID:()=>reader},Items:{get:()=>({key:"B",parentItemID:7})}});
  expect(getActiveReaderByAttachmentKey("A")).toBeNull();
  expect(getActiveReaderByAttachmentKey("B")).toBe(reader);
});

it("shares concurrent reads, serializes writes and refuses corrupt history", async () => {
  let pending = 0;
  const writes:string[] = [];
  vi.stubGlobal("Zotero",{DataDirectory:{dir:"local"}});
  vi.stubGlobal("PathUtils",{join:(...parts:string[])=>parts.join("/")});
  vi.stubGlobal("IOUtils",{exists: async (path:string)=>path.endsWith("bad.json"),
    readUTF8:async ()=>"broken",makeDirectory:async ()=>{},
    writeUTF8:async (_:string,data:string)=>{
      expect(++pending).toBe(1);
      await Promise.resolve();
      writes.push(JSON.parse(data).sessions[0].title);
      pending--;
    }});
  const storage = new LocalDocumentStorage();
  const [a,b] = await Promise.all([storage.load("A"),storage.load("A")]);
  expect(a).toBe(b);
  const first = storage.save(a);
  b.sessions[0].title = "updated";
  await Promise.all([first,storage.save(b)]);
  expect(writes).toEqual(["默认对话","updated"]);
  await expect(storage.load("bad")).rejects.toThrow("已保留原文件");
});

it("keeps citations out of code and links and suppresses external images", () => {
  const html = renderMarkdownWithMath('[P.1] `[P.2]` [see [P.3]](https://example.com) ![image](https://example.com/p)\n\n~~~\n[P.4] $a$\n~~~');
  expect(html.match(/data-page/g)).toHaveLength(1);
  expect(html).not.toContain("<img");
  expect(html).not.toContain("katex");
});

it("exports deduplicated page links without tool payloads or images", () => {
  vi.stubGlobal("Zotero",{Libraries:{userLibraryID:1}});
  const session = createEmptySession("A");
  session.turns.push({id:"u",createdAt:1,role:"user",content:"[P.2] [P.2] `[P.3]`",
    images:[{id:"i",mimeType:"image/png",dataUrl:"secret"}]});
  const md = sessionMarkdown(session, {key:"A",libraryID:1,isPDFAttachment:()=>true} as Zotero.Item);
  expect(md.match(/zotero:\/\/open-pdf\/library\/items\/A\?page=2/g)).toHaveLength(1);
  expect(md).not.toContain("page=3");
  expect(md).not.toContain("secret");
});
