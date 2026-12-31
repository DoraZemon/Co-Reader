export interface ApiProfile {
  id: string;
  name: string;
  baseUrl: string;
  apiKey: string;
  models: string[];
  presetId?: string;
}

export interface PluginSettings {
  profiles: ApiProfile[];
  activeProfileId: string;
  activeModel: string;
  defaultContextBudget: number;
  allowPdfRead: boolean;
  allowPdfScreenshot: boolean;
  autoPinOnSend: boolean;
  systemPrompt: string;
}

export interface QuoteRef {
  id: string;
  text: string;
  pageNumber: number; // 1-based
  /** Normalized bounding box in page coordinates [0..1] */
  rect?: { x: number; y: number; width: number; height: number };
}

export interface ImageAttachment {
  id: string;
  dataUrl: string; // data:image/png;base64,... or image/jpeg
  mimeType: string;
  pageNumber?: number;
  rect?: { x: number; y: number; width: number; height: number };
  label?: string;
}

export interface ToolCallRecord {
  id: string;
  name: string;
  argumentsJson: string;
  resultText: string;
  imageDataUrl?: string;
  pageNumber?: number;
  createdAt: number;
}

export interface RequestUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  cachedTokens?: number;
}

export interface PinAnchor {
  id: string;
  messageId: string;
  sessionId: string;
  pageNumber: number; // 1-based
  /** Normalized position [0..1] relative to PDF page width/height */
  x: number;
  y: number;
  label: string;
  createdAt: number;
}

export interface ChatTurn {
  id: string;
  role: "user" | "assistant";
  content: string;
  quotes?: QuoteRef[];
  images?: ImageAttachment[];
  toolCalls?: ToolCallRecord[];
  usage?: RequestUsage;
  pinIds?: string[];
  createdAt: number;
}

export interface GenerationOptions {
  mode?: "stream" | "json";
  effort?: "low" | "medium" | "high";
  limit?: number;
  limitField?: "max_tokens";
  temperature?: number;
  toolLimit?: number;
}

export interface ChatSession {
  generation?: GenerationOptions;
  id: string;
  title: string;
  attachmentKey: string;
  createdAt: number;
  updatedAt: number;
  contextBudget: number;
  summary: string;
  summarizedTurnCount: number;
  turns: ChatTurn[];
  usageStats: {
    totalRequests: number;
    usageReportedRequests: number;
    totalPromptTokens: number;
    totalCachedTokens: number;
    totalCompletionTokens: number;
  };
}

export interface DocumentStoreData {
  version: number;
  attachmentKey: string;
  activeSessionId: string;
  sessions: ChatSession[];
  pins: PinAnchor[];
}

export interface ContextEstimate {
  systemTokens: number;
  summaryTokens: number;
  historyTokens: number;
  draftTokens: number;
  toolDefTokens: number;
  totalTokens: number;
  budget: number;
  utilization: number;
  cacheHitRate: number | null;
  partialCacheStats: boolean;
}

export interface OpenAIMessagePart {
  type: "text" | "image_url";
  text?: string;
  image_url?: { url: string; detail?: "auto" | "low" | "high" };
}

export interface OpenAIChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | OpenAIMessagePart[] | null;
  reasoning_content?: string;
  tool_call_id?: string;
  name?: string;
  tool_calls?: Array<{
    id: string;
    type: "function";
    function: {
      name: string;
      arguments: string;
    };
  }>;
}

export interface OpenAIToolDefinition {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export interface ToolExecutionResult {
  text: string;
  imageDataUrl?: string;
  pageNumber?: number;
}

export interface PdfToolRuntime {
  allowPdfRead: boolean;
  allowPdfScreenshot: boolean;
  searchPdf(query: string, maxResults?: number): Promise<ToolExecutionResult>;
  readPdfPage(params: {
    page: number;
    region?: "full" | "top" | "bottom" | "left" | "right";
    offset?: number;
    maxChars?: number;
  }): Promise<ToolExecutionResult>;
  renderPdfRegion(params: {
    page: number;
    region?: "full" | "top" | "bottom" | "left" | "right";
    rect?: { x: number; y: number; width: number; height: number };
  }): Promise<ToolExecutionResult>;
}
