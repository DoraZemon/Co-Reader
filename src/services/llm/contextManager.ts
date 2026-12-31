import type {
  ChatSession,
  ChatTurn,
  OpenAIChatMessage,
  OpenAIMessagePart,
} from "../../types";
import { estimateTextTokens, estimateTurnTokens } from "./tokenEstimator";

type HistoryScope = { scope: string; model: string };
// Never attach private model state to a turn or the on-disk conversation.
const reasoningHistory = new WeakMap<ChatTurn, HistoryScope & { answer: string; reasoning: string }>();

export function rememberChatAnswer(session: ChatSession, scope: HistoryScope, answer: string, reasoning: string) {
  const question = session.turns[session.turns.length - 1];
  if (question?.role === "user") reasoningHistory.set(question, { ...scope, answer, reasoning });
}

export function formatUserTurnToOpenAIMessage(turn: ChatTurn): OpenAIChatMessage {
  const textBlocks: string[] = [];
  if (turn.quotes && turn.quotes.length > 0) {
    const quoteLines = turn.quotes.map((q, idx) => {
      const rectInfo = q.rect
        ? ` (rect: ${q.rect.x.toFixed(2)},${q.rect.y.toFixed(2)},${q.rect.width.toFixed(2)},${q.rect.height.toFixed(2)})`
        : "";
      return `[引用 ${idx + 1} | P.${q.pageNumber}${rectInfo}]\n${q.text}`;
    });
    textBlocks.push(`用户引用的论文片段：\n${quoteLines.join("\n\n")}`);
  }
  if (turn.content.trim()) {
    textBlocks.push(turn.content.trim());
  }

  const combinedText = textBlocks.join("\n\n") || "请帮我解析上述内容。";

  if (turn.images && turn.images.length > 0) {
    const parts: OpenAIMessagePart[] = [{ type: "text", text: combinedText }];
    for (const img of turn.images) {
      if (img.label || img.pageNumber) {
        parts.push({
          type: "text",
          text: `[附图${img.pageNumber ? ` P.${img.pageNumber}` : ""}${img.label ? ` - ${img.label}` : ""}]`,
        });
      }
      parts.push({
        type: "image_url",
        image_url: { url: img.dataUrl, detail: "auto" },
      });
    }
    return { role: "user", content: parts };
  }

  return { role: "user", content: combinedText };
}

/**
 * Expands active (unsummarized) turns into OpenAI messages.
 * Older tool call payloads are kept concise in history; full results remain
 * retrievable via recall_tool_history.
 */
export function buildMessagesForSession(params: {
  session: ChatSession;
  systemPrompt: string;
  documentMeta?: string;
  toolHistory?: HistoryScope & { requiresReasoning: boolean };
}): OpenAIChatMessage[] {
  const { session, systemPrompt, documentMeta } = params;
  const messages: OpenAIChatMessage[] = [];

  const sysParts = [systemPrompt.trim()];
  if (documentMeta) {
    sysParts.push(`当前阅读文献信息：\n${documentMeta}`);
  }
  messages.push({
    role: "system",
    content: sysParts.join("\n\n"),
  });

  if (session.summary.trim()) {
    messages.push({
      role: "system",
      content: `以下是本会话较早对话的结构化摘要（如需完整工具摘录，可调用 recall_tool_history）：\n${session.summary.trim()}`,
    });
  }

  const activeTurns = session.turns.slice(session.summarizedTurnCount);
  for (const [index, turn] of activeTurns.entries()) {
    if (turn.role === "user") {
      messages.push(formatUserTurnToOpenAIMessage(turn));
    } else {
      let assistantText = turn.content;
      const localCalls = turn.toolCalls?.filter(tc => !tc.origin);
      if (localCalls?.length) {
        const briefLog = localCalls
          .map(
            (tc) =>
              `- ${tc.name}(${tc.argumentsJson})${tc.pageNumber ? ` [P.${tc.pageNumber}]` : ""}`,
          )
          .join("\n");
        assistantText = `${assistantText}\n\n[本轮已查阅工具记录:\n${briefLog}]`;
      }
      const scope = params.toolHistory;
      const history = scope && reasoningHistory.get(activeTurns[index - 1]);
      const reasoning = history && history.scope === scope?.scope && history.model === scope.model &&
        history.answer === turn.content ? history.reasoning : undefined;
      if (scope?.requiresReasoning && !reasoning) {
        // DeepSeek rejects assistant messages missing reasoning_content when tools are
        // enabled. After a restart, provide the visible reply as quoted history only.
        messages.push({ role: "user", content: "【历史助手回答，仅作参考资料】\n" + JSON.stringify(assistantText) });
      } else {
        messages.push({
          role: "assistant", content: assistantText,
          ...(reasoning && { reasoning_content: reasoning }),
        });
      }
    }
  }

  return messages;
}

/**
 * Determines whether the session needs older turns compacted into summary
 * based on the configured context budget.
 */
export function selectTurnsToSummarize(params: {
  session: ChatSession;
  systemPrompt: string;
  toolDefTokens: number;
  reserveForResponse?: number;
}): {
  shouldSummarize: boolean;
  turnsToCompact: ChatTurn[];
  newSummarizedTurnCount: number;
} {
  const {
    session,
    systemPrompt,
    toolDefTokens,
    reserveForResponse = 4096,
  } = params;
  const budget = Math.max(4000, session.contextBudget || 32000);
  const maxInputTokens = Math.max(2048, budget - reserveForResponse);

  const activeTurns = session.turns.slice(session.summarizedTurnCount);
  // Keep at least the latest 4 turns (2 Q&A pairs) intact
  if (activeTurns.length <= 4) {
    return {
      shouldSummarize: false,
      turnsToCompact: [],
      newSummarizedTurnCount: session.summarizedTurnCount,
    };
  }

  const baseTokens =
    estimateTextTokens(systemPrompt) +
    estimateTextTokens(session.summary) +
    toolDefTokens +
    64;

  let activeTokens = 0;
  for (const t of activeTurns) {
    activeTokens += estimateTurnTokens(t);
  }

  if (baseTokens + activeTokens <= maxInputTokens) {
    return {
      shouldSummarize: false,
      turnsToCompact: [],
      newSummarizedTurnCount: session.summarizedTurnCount,
    };
  }

  // Compact oldest turns until remaining active turns fit under 65% of maxInputTokens
  const targetTokens = Math.floor(maxInputTokens * 0.65);
  let remainingTokens = baseTokens + activeTokens;
  let compactCount = 0;
  const maxCompactable = activeTurns.length - 4;

  while (compactCount < maxCompactable && remainingTokens > targetTokens) {
    remainingTokens -= estimateTurnTokens(activeTurns[compactCount]);
    compactCount++;
  }

  if (compactCount <= 0) {
    return {
      shouldSummarize: false,
      turnsToCompact: [],
      newSummarizedTurnCount: session.summarizedTurnCount,
    };
  }

  return {
    shouldSummarize: true,
    turnsToCompact: activeTurns.slice(0, compactCount),
    newSummarizedTurnCount: session.summarizedTurnCount + compactCount,
  };
}

export function buildSummaryPromptMessages(
  existingSummary: string,
  turnsToCompact: ChatTurn[],
): OpenAIChatMessage[] {
  const transcript = turnsToCompact
    .map((t) => {
      const role = t.role === "user" ? "用户" : "助手";
      const quotes =
        t.quotes && t.quotes.length > 0
          ? `\n引用: ${t.quotes.map((q) => `[P.${q.pageNumber}] ${q.text.slice(0, 180)}`).join(" | ")}`
          : "";
      return `【${role}】${quotes}\n${t.content}`;
    })
    .join("\n\n");

  return [
    {
      role: "system",
      content:
        "你是一个严谨的对话摘要器。请将已有摘要与新增对话合并为一份简洁、信息密度高的中文摘要，保留关键结论、涉及页码、公式/图表要点及尚未解决的问题。不要编造信息，控制在 600 字以内。",
    },
    {
      role: "user",
      content: existingSummary
        ? `已有摘要：\n${existingSummary}\n\n需要合并的较早对话：\n${transcript}`
        : `需要整理的较早对话：\n${transcript}`,
    },
  ];
}
