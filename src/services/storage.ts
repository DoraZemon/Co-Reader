import type { ChatSession, DocumentStoreData } from "../types";
import { loadSettings } from "../utils/prefs";
import { getIOUtils, getPathUtils } from "../utils/runtime";

const STORE_VERSION = 1;

export function createId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

export function createEmptySession(
  attachmentKey: string,
  title = "新对话",
  contextBudget?: number,
): ChatSession {
  const now = Date.now();
  return {
    id: createId("sess"),
    title,
    attachmentKey,
    createdAt: now,
    updatedAt: now,
    contextBudget: contextBudget ?? 32000,
    summary: "",
    summarizedTurnCount: 0,
    turns: [],
    usageStats: {
      totalRequests: 0,
      usageReportedRequests: 0,
      totalPromptTokens: 0,
      totalCachedTokens: 0,
      totalCompletionTokens: 0,
    },
  };
}

export function createEmptyDocumentStore(
  attachmentKey: string,
  defaultBudget?: number,
): DocumentStoreData {
  const session = createEmptySession(attachmentKey, "默认对话", defaultBudget);
  return {
    version: STORE_VERSION,
    attachmentKey,
    activeSessionId: session.id,
    sessions: [session],
    pins: [],
  };
}

/**
 * Local JSON storage under <Zotero Data Directory>/co-reader/<attachmentKey>.json.
 * Keeps chat history, summaries, tool logs, and pins strictly local without bloating
 * Zotero's synced database.
 */
export class LocalDocumentStorage {
  private loading = new Map<string, Promise<DocumentStoreData>>();
  private writes = new Map<string, Promise<void>>();
  private cache = new Map<string, DocumentStoreData>();

  private getStorageDirPath(): string | null {
    const pathUtils = getPathUtils();
    if (!pathUtils || !Zotero?.DataDirectory?.dir) return null;
    return pathUtils.join(Zotero.DataDirectory.dir, "co-reader");
  }

  private getDocFilePath(attachmentKey: string): string | null {
    const pathUtils = getPathUtils();
    const dir = this.getStorageDirPath();
    if (!pathUtils || !dir) return null;
    const safeKey = attachmentKey.replace(/[^a-zA-Z0-9_-]/g, "_");
    return pathUtils.join(dir, `${safeKey}.json`);
  }

  async ensureDir(): Promise<void> {
    const ioUtils = getIOUtils();
    const dir = this.getStorageDirPath();
    if (!ioUtils || !dir) return;
    await ioUtils.makeDirectory(dir, { ignoreExisting: true });
  }

  async load(attachmentKey: string): Promise<DocumentStoreData> {
    const cached = this.cache.get(attachmentKey);
    if (cached) {
      return cached;
    }

    const pending = this.loading.get(attachmentKey);
    if (pending) return pending;
    const read = this.read(attachmentKey);
    this.loading.set(attachmentKey, read);
    try { return await read; }
    finally { this.loading.delete(attachmentKey); }
  }

  private async read(attachmentKey: string): Promise<DocumentStoreData> {
    const defaultBudget = loadSettings().defaultContextBudget;
    const ioUtils = getIOUtils();
    const filePath = this.getDocFilePath(attachmentKey);
    if (ioUtils && filePath) {
      try {
        const exists = await ioUtils.exists(filePath);
        if (exists) {
          const raw = await ioUtils.readUTF8(filePath);
          const parsed = JSON.parse(raw) as DocumentStoreData;
          if (parsed && Array.isArray(parsed.sessions) && parsed.sessions.length > 0) {
            parsed.pins = Array.isArray(parsed.pins) ? parsed.pins : [];
            if (!parsed.sessions.some((s) => s.id === parsed.activeSessionId)) {
              parsed.activeSessionId = parsed.sessions[0].id;
            }
            if (parsed.attachmentKey !== attachmentKey) throw new Error("文献标识不匹配");
            this.cache.set(attachmentKey, parsed);
            return parsed;
          }
          throw new Error("会话格式无效");
        }
      } catch (err) {
        throw new Error("无法读取本地记录，已保留原文件。" + String(err));
      }
    }

    const fresh = createEmptyDocumentStore(attachmentKey, defaultBudget);
    this.cache.set(attachmentKey, fresh);
    return fresh;
  }

  async save(data: DocumentStoreData): Promise<void> {
    this.cache.set(data.attachmentKey, data);
    const ioUtils = getIOUtils();
    const filePath = this.getDocFilePath(data.attachmentKey);
    if (!ioUtils || !filePath) return;
    const json = JSON.stringify(data);
    const previous = this.writes.get(filePath);
    const write = (previous ?? Promise.resolve()).catch(() => {}).then(async () => {
      await this.ensureDir();
      await ioUtils.writeUTF8(filePath, json, { tmpPath: filePath + ".tmp" });
    });
    this.writes.set(filePath, write);
    try { await write; }
    finally { if (this.writes.get(filePath) === write) this.writes.delete(filePath); }
  }

  clearCache(attachmentKey?: string): void {
    if (attachmentKey) {
      this.cache.delete(attachmentKey);
    } else {
      this.cache.clear();
    }
  }
}
