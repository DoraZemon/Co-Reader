import { describe, expect, it } from "vitest";
import { extractPageText, searchPagesText } from "../src/reader/pdfExtractor";
import {
  estimateSessionContext,
  estimateTextTokens,
} from "../src/services/llm/tokenEstimator";
import { selectTurnsToSummarize } from "../src/services/llm/contextManager";
import {
  MAX_TOOL_CALLS_PER_TURN,
  buildPdfToolDefinitions,
  runAgentTurn,
} from "../src/services/llm/agentLoop";
import { createEmptySession } from "../src/services/storage";
import { renderMarkdownWithMath } from "../src/utils/markdown";
import { normalizeBaseUrl, normalizeModelsUrl } from "../src/services/llm/openaiClient";
import { PROVIDER_PRESETS, inferPresetFromBaseUrl } from "../src/utils/presets";
import type { ApiProfile, PdfToolRuntime } from "../src/types";

describe("pdfExtractor", () => {
  it("extracts two-column academic page in left-then-right reading order", () => {
    const items = [];
    for (let i = 0; i < 8; i++) {
      const ty = 700 - i * 30;
      items.push({ str: `LeftLine${i}`, transform: [1, 0, 0, 1, 50, ty], width: 180 });
      items.push({ str: `RightLine${i}`, transform: [1, 0, 0, 1, 340, ty], width: 180 });
    }
    const res = extractPageText({
      items,
      pageWidth: 600,
      pageHeight: 800,
    });
    expect(res.columnLayout).toBe("two-column");
    expect(res.text.indexOf("LeftLine7")).toBeLessThan(res.text.indexOf("RightLine0"));
  });

  it("supports offset pagination and keyword search", () => {
    const items = [
      { str: "Transformer attention mechanism in detail.", transform: [1, 0, 0, 1, 40, 700], width: 300 },
    ];
    const page1 = extractPageText({
      items,
      pageWidth: 600,
      pageHeight: 800,
      maxChars: 20,
    });
    expect(page1.nextOffset).toBe(20);

    const hits = searchPagesText(
      [
        { pageNumber: 1, text: "Introduction to neural networks." },
        { pageNumber: 2, text: "Scaled dot-product attention is computed as softmax(QK^T)." },
      ],
      "attention",
    );
    expect(hits).toHaveLength(1);
    expect(hits[0].pageNumber).toBe(2);
    expect(hits[0].matchCount).toBe(1);
  });
});

describe("context budget & token estimator", () => {
  it("estimates mixed CJK/English tokens and triggers compaction when over budget", () => {
    expect(estimateTextTokens("你好世界 hello world")).toBeGreaterThan(3);

    const session = createEmptySession("ATT1", "Test", 4000);
    for (let i = 0; i < 10; i++) {
      session.turns.push({
        id: `m_${i}`,
        role: i % 2 === 0 ? "user" : "assistant",
        content: "这是一段较长的论文讨论内容。".repeat(80),
        createdAt: Date.now(),
      });
    }
    const plan = selectTurnsToSummarize({
      session,
      systemPrompt: "sys",
      toolDefTokens: 200,
      reserveForResponse: 1000,
    });
    expect(plan.shouldSummarize).toBe(true);
    expect(plan.turnsToCompact.length).toBeGreaterThan(0);
    expect(plan.newSummarizedTurnCount).toBe(plan.turnsToCompact.length);

    const est = estimateSessionContext({
      session,
      systemPrompt: "sys",
      draftText: "新问题",
      draftQuotes: [],
      draftImages: [],
      tools: buildPdfToolDefinitions({ allowPdfRead: true, allowPdfScreenshot: true }),
    });
    expect(est.totalTokens).toBeGreaterThan(0);
    expect(est.budget).toBe(4000);
  });
});

describe("agentLoop", () => {
  const mockProfile: ApiProfile = {
    id: "p1",
    name: "Mock",
    baseUrl: "https://example.com/v1",
    apiKey: "test",
    models: ["mock-model"],
  };

  it("executes PDF tool calls and enforces max tool call limit", async () => {
    const session = createEmptySession("ATT2", "Agent Test", 32000);
    session.turns.push({
      id: "u1",
      role: "user",
      content: "请查一下第 3 页的公式",
      createdAt: Date.now(),
    });

    const runtime: PdfToolRuntime = {
      allowPdfRead: true,
      allowPdfScreenshot: true,
      async searchPdf(q) {
        return { text: `Found ${q} on P.3`, pageNumber: 3 };
      },
      async readPdfPage({ page }) {
        return { text: `[P.${page}] E = mc^2`, pageNumber: page };
      },
      async renderPdfRegion({ page }) {
        return {
          text: `Rendered P.${page}`,
          imageDataUrl: "data:image/jpeg;base64,AAAA",
          pageNumber: page,
        };
      },
    };

    let round = 0;
    const res = await runAgentTurn({
      profile: mockProfile,
      model: "mock-model",
      session,
      systemPrompt: "system",
      pdfRuntime: runtime,
      completionFn: async () => {
        round++;
        if (round === 1) {
          return {
            content: "",
            toolCalls: [
              {
                id: "call_1",
                name: "read_pdf_page",
                argumentsJson: JSON.stringify({ page: 3 }),
              },
            ],
            finishReason: "tool_calls",
            usage: { promptTokens: 500, completionTokens: 20, totalTokens: 520, cachedTokens: 200 },
          };
        }
        return {
          content: "第 3 页的核心公式是 $E = mc^2$ [P.3]。",
          toolCalls: [],
          finishReason: "stop",
          usage: { promptTokens: 800, completionTokens: 40, totalTokens: 840, cachedTokens: 500 },
        };
      },
    });

    expect(res.toolCalls).toHaveLength(1);
    expect(res.toolCalls[0].name).toBe("read_pdf_page");
    expect(res.finalText).toContain("E = mc^2");
    expect(res.aggregatedUsage?.cachedTokens).toBe(700);
    expect(MAX_TOOL_CALLS_PER_TURN).toBe(12);
  });
});

describe("renderMarkdownWithMath", () => {
  it("renders LaTeX math and clickable [P.n] citations", () => {
    const html = renderMarkdownWithMath("公式 $a^2 + b^2 = c^2$ 见 [P.5]。");
    expect(html).toContain("katex");
    expect(html).toContain('data-page="5"');
  });
});

describe("provider presets & OpenAI URL normalization", () => {
  it("normalizes chat completions and models endpoints across versioned providers", () => {
    expect(normalizeBaseUrl("https://api.openai.com/v1")).toBe(
      "https://api.openai.com/v1/chat/completions",
    );
    expect(normalizeBaseUrl("https://open.bigmodel.cn/api/paas/v4")).toBe(
      "https://open.bigmodel.cn/api/paas/v4/chat/completions",
    );
    expect(
      normalizeBaseUrl("https://generativelanguage.googleapis.com/v1beta/openai"),
    ).toBe(
      "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
    );
    expect(normalizeModelsUrl("https://api.deepseek.com/v1")).toBe(
      "https://api.deepseek.com/v1/models",
    );
    expect(
      normalizeModelsUrl("https://ark.cn-beijing.volces.com/api/v3/chat/completions"),
    ).toBe("https://ark.cn-beijing.volces.com/api/v3/models");
  });

  it("infers presets from base URLs and ships valid defaults", () => {
    expect(PROVIDER_PRESETS.length).toBeGreaterThanOrEqual(8);
    expect(inferPresetFromBaseUrl("https://api.deepseek.com/v1")?.id).toBe("deepseek");
    expect(inferPresetFromBaseUrl("http://127.0.0.1:11434/v1")?.id).toBe("ollama");
  });
});
