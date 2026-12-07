import type {
  ChatSession,
  ChatTurn,
  ContextEstimate,
  ImageAttachment,
  OpenAIToolDefinition,
  QuoteRef,
} from "../../types";

const TOKENS_PER_IMAGE = 768;

/**
 * Lightweight heuristic token estimator for mixed CJK + Latin text.
 * Matches typical BPE tokenizers within ~10-15% without bundling tiktoken.
 */
export function estimateTextTokens(text: string): number {
  if (!text) return 0;
  let cjkCount = 0;
  let otherCount = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0x3000 && code <= 0x303f) ||
      (code >= 0xff00 && code <= 0xffef)
    ) {
      cjkCount++;
    } else {
      otherCount++;
    }
  }
  // CJK ~ 0.65-0.8 token/char; ASCII/Latin ~ 0.28 token/char
  return Math.ceil(cjkCount * 0.75 + otherCount * 0.28);
}

export function estimateTurnTokens(turn: ChatTurn): number {
  let total = 8 + estimateTextTokens(turn.content);
  if (turn.quotes?.length) {
    for (const q of turn.quotes) {
      total += 12 + estimateTextTokens(q.text);
    }
  }
  if (turn.images?.length) {
    total += turn.images.length * TOKENS_PER_IMAGE;
  }
  if (turn.toolCalls?.length) {
    for (const tc of turn.toolCalls) {
      total +=
        16 +
        estimateTextTokens(tc.name) +
        estimateTextTokens(tc.argumentsJson) +
        estimateTextTokens(tc.resultText);
      if (tc.imageDataUrl) {
        total += TOKENS_PER_IMAGE;
      }
    }
  }
  return total;
}

export function estimateToolDefsTokens(tools: OpenAIToolDefinition[]): number {
  if (!tools.length) return 0;
  return estimateTextTokens(JSON.stringify(tools));
}

export function estimateSessionContext(params: {
  session: ChatSession;
  systemPrompt: string;
  draftText: string;
  draftQuotes: QuoteRef[];
  draftImages: ImageAttachment[];
  tools: OpenAIToolDefinition[];
}): ContextEstimate {
  const { session, systemPrompt, draftText, draftQuotes, draftImages, tools } =
    params;

  const systemTokens = estimateTextTokens(systemPrompt) + 12;
  const summaryTokens = session.summary
    ? estimateTextTokens(session.summary) + 24
    : 0;

  const activeTurns = session.turns.slice(session.summarizedTurnCount);
  let historyTokens = 0;
  for (const turn of activeTurns) {
    historyTokens += estimateTurnTokens(turn);
  }

  let draftTokens = estimateTextTokens(draftText);
  for (const q of draftQuotes) {
    draftTokens += 12 + estimateTextTokens(q.text);
  }
  draftTokens += draftImages.length * TOKENS_PER_IMAGE;

  const toolDefTokens = estimateToolDefsTokens(tools);
  const totalTokens =
    systemTokens + summaryTokens + historyTokens + draftTokens + toolDefTokens;
  const budget = Math.max(4000, session.contextBudget || 32000);
  const utilization = Math.min(1, totalTokens / budget);

  const stats = session.usageStats;
  const cacheHitRate =
    stats.totalPromptTokens > 0
      ? Math.min(1, stats.totalCachedTokens / stats.totalPromptTokens)
      : null;
  const partialCacheStats =
    stats.totalRequests > 0 &&
    stats.usageReportedRequests > 0 &&
    stats.usageReportedRequests < stats.totalRequests;

  return {
    systemTokens,
    summaryTokens,
    historyTokens,
    draftTokens,
    toolDefTokens,
    totalTokens,
    budget,
    utilization,
    cacheHitRate,
    partialCacheStats,
  };
}
