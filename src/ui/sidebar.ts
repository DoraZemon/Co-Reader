import { generationControls } from "./generation";
import { confirmIndexAction, runIndexAction, type IndexAction, type StorePage } from "./indexActions";
import { answerMarkdown, webSource } from "../services/llm/citations";
import { modelOptions, profileScope, resolveOptions, searchEnabled, validateOptions } from "../services/llm/modelOptions";
import { currentIndex, validateIndex } from "../services/llm/vectorStores";
import type {
  ApiProfile,
  ChatSession,
  ChatTurn,
  DocumentStoreData,
  ImageAttachment,
  ModelOptions,
  PinAnchor,
  QuoteRef,
} from "../types";
import {
  LocalDocumentStorage,
  createEmptySession,
  createId,
} from "../services/storage";
import { saveTurnAsZoteroNote, sessionMarkdown } from "../services/zoteroNote";
import {
  buildPdfToolDefinitions,
  pdfPermissions,
  runAgentTurn,
} from "../services/llm/agentLoop";
import { estimateSessionContext } from "../services/llm/tokenEstimator";
import {
  buildDocumentMetadataText,
  captureCurrentPageAttachment,
  createPdfToolRuntime,
  getActiveReaderByAttachmentKey,
  getCurrentPageNumber,
  getSelectedTabReader,
  navigateReaderToPage,
  safeGetZoteroItem,
  safeGetZoteroItemByKey,
  showReaderToast,
} from "../reader/pdfBridge";
import { PdfPinOverlayManager } from "../reader/pinOverlay";
import { startInteractiveSnip } from "../reader/readerHooks";
import { config } from "../../package.json";
import { renderMarkdownWithMath } from "../utils/markdown";
import {
  getActiveProfileAndModel,
  loadSettings,
  onSettingsChange,
  saveSettings,
} from "../utils/prefs";
import {
  getMainWindow,
  createAbortController,
  createFileReader,
  escapeCssAttrValue,
  setHtmlContent,
} from "../utils/runtime";

interface DraftState {
  text: string;
  quotes: QuoteRef[];
  images: ImageAttachment[];
}

export class CoReaderSidebarController {
  private storage: LocalDocumentStorage;
  private pinManager: PdfPinOverlayManager;
  private drafts = new Map<string, DraftState>();
  private mounts = new Map<HTMLElement, { key: string; item: Zotero.Item }>();
  private windows = new Map<string, Window>();
  private revisions = new WeakMap<HTMLElement, number>();
  private storePages = new Map<string, StorePage>();
  private unsubscribe = onSettingsChange(() => this.refreshAll());
  private panelState = new Map<string, { open: boolean; advanced: boolean; scroll: number }>();

  public unmount(container: HTMLElement) {
    this.revisions.set(container, (this.revisions.get(container) ?? 0) + 1);
    this.mounts.delete(container);
  }

  public destroy() {
    this.unsubscribe();
    for (const request of this.activeAbort.values()) request.abort();
    for (const container of this.mounts.keys()) this.unmount(container);
    for (const win of this.windows.values()) win.close();
    this.windows.clear();
  }

  private detach(key: string, item: Zotero.Item, at?: { x: number; y: number }) {
    const existing = this.windows.get(key);
    if (existing && !existing.closed) return existing.focus();
    const win: Window = getMainWindow().openDialog(
      "chrome://" + config.addonRef + "/content/chat.xhtml", "_blank",
      "chrome,dialog=no,resizable,width=510,height=760," +
        (at ? "left=" + at.x + ",top=" + at.y : "centerscreen"),
    );
    if (!win) return;
    this.windows.set(key, win);
    const ready = () => {
      const host = win.document.getElementById("cr-window") as HTMLElement | null;
      if (!host) return;
      win.document.title = "Co-Reader · " + (item.getField("title") || key);
      this.ensureStylesheet(host, win.document);
      this.mounts.set(host, { key, item });
      win.addEventListener("unload", () => {
        this.unmount(host);
        if (this.windows.get(key) === win) this.windows.delete(key);
        this.rerenderIfMounted(key);
      }, { once: true });
      this.rerenderIfMounted(key);
    };
    if (win.document.getElementById("cr-window")) ready();
    else win.addEventListener("load", ready, { once: true });
  }
  private activeAbort = new Map<string, AbortController>();
  private streamingText = new Map<string, string>();
  private statusByKey = new Map<string, string>();


  constructor(storage: LocalDocumentStorage, pinManager: PdfPinOverlayManager) {
    this.storage = storage;
    this.pinManager = pinManager;
  }

  private getDraft(attachmentKey: string): DraftState {
    let d = this.drafts.get(attachmentKey);
    if (!d) {
      d = { text: "", quotes: [], images: [] };
      this.drafts.set(attachmentKey, d);
    }
    return d;
  }

  private getActiveSession(store: DocumentStoreData): ChatSession {
    return (
      store.sessions.find((s) => s.id === store.activeSessionId) ??
      store.sessions[0]
    );
  }

  public addQuoteToDraft(attachmentKey: string, quote: QuoteRef): void {
    const draft = this.getDraft(attachmentKey);
    draft.quotes.push(quote);
    this.rerenderIfMounted(attachmentKey);
  }

  public addImageToDraft(attachmentKey: string, image: ImageAttachment): void {
    const draft = this.getDraft(attachmentKey);
    draft.images.push(image);
    this.rerenderIfMounted(attachmentKey);
  }

  public async focusMessageFromPin(pin: PinAnchor, key: string): Promise<void> {
    const store = await this.storage.load(key);
    if (!store.sessions.some(s => s.id === pin.sessionId)) return;
    if (store.activeSessionId !== pin.sessionId) {
      if (this.activeAbort.has(key)) {
        this.statusByKey.set(key, "请先停止生成，再切换到其他对话。");
        this.rerenderIfMounted(key);
        return;
      }
      store.activeSessionId = pin.sessionId;
      await this.storage.save(store);
    }
    this.windows.get(key)?.focus();
    for (const [container, binding] of this.mounts) {
      if (binding.key !== key) continue;
      await this.renderIntoContainer(container, key, binding.item);
      const target = container.querySelector<HTMLElement>(
        `[data-msg-id="${escapeCssAttrValue(pin.messageId)}"]`,
      );
      if (target) {
        target.scrollIntoView({ behavior: "smooth", block: "center" });
        target.classList.add("is-focused");
        container.ownerDocument?.defaultView?.setTimeout(() => target.classList.remove("is-focused"), 2200);
      }
    }
  }

  public async startManualPinPlacement(
    attachmentKey: string,
    reader: any,
    targetMessageId?: string,
  ): Promise<void> {
    const store = await this.storage.load(attachmentKey);
    const session = this.getActiveSession(store);
    const messageId =
      targetMessageId ??
      session.turns[session.turns.length - 1]?.id ??
      "";
    if (!messageId) {
      const msg = "当前会话还没有消息，发送一条消息后再放置大头针。";
      this.statusByKey.set(attachmentKey, msg);
      showReaderToast(reader, msg);
      this.rerenderIfMounted(attachmentKey);
      return;
    }

    this.statusByKey.set(attachmentKey, "请在 PDF 页面上点击放置 📌 大头针（按 Esc 取消）...");
    this.rerenderIfMounted(attachmentKey);

    this.pinManager.startManualPinPlacement(
      reader,
      async ({ pageNumber, x, y }) => {
        const turn = session.turns.find((t) => t.id === messageId);
        const pin: PinAnchor = {
          id: createId("pin"),
          messageId,
          sessionId: session.id,
          pageNumber,
          x,
          y,
          label: (turn?.content || "对话锚点").replace(/\s+/g, " ").slice(0, 18),
          createdAt: Date.now(),
        };
        store.pins.push(pin);
        if (turn) {
          turn.pinIds = [...(turn.pinIds ?? []), pin.id];
        }
        await this.storage.save(store);
        this.pinManager.setPins(attachmentKey, store.pins, reader);
        this.statusByKey.set(attachmentKey, `已在第 ${pageNumber} 页放置大头针。`);
        this.rerenderIfMounted(attachmentKey);
      },
      () => {
        this.statusByKey.set(attachmentKey, "");
        this.rerenderIfMounted(attachmentKey);
      },
    );
  }

  public async removePin(attachmentKey: string, pin: PinAnchor): Promise<void> {
    const store = await this.storage.load(attachmentKey);
    store.pins = store.pins.filter((p) => p.id !== pin.id);
    for (const s of store.sessions) {
      for (const t of s.turns) {
        if (t.pinIds) {
          t.pinIds = t.pinIds.filter((id) => id !== pin.id);
        }
      }
    }
    await this.storage.save(store);
    const reader = getActiveReaderByAttachmentKey(attachmentKey);
    this.pinManager.setPins(attachmentKey, store.pins, reader);
    this.rerenderIfMounted(attachmentKey);
  }

  private ensureStylesheet(container: HTMLElement, doc: Document): void {
    const linkId = "coreader-sidebar-stylesheet";
    const href = `chrome://${config.addonRef}/content/coreader.css`;
    const rootNode = container.getRootNode?.();
    if (rootNode && (rootNode as ShadowRoot).host) {
      const shadow = rootNode as ShadowRoot;
      if (!shadow.getElementById(linkId)) {
        const link = doc.createElementNS("http://www.w3.org/1999/xhtml", "link");
        link.id = linkId;
        link.setAttribute("rel", "stylesheet");
        link.setAttribute("href", href);
        shadow.prepend(link);
      }
      return;
    }
    if (doc.documentElement && !doc.getElementById(linkId)) {
      const link = doc.createElementNS("http://www.w3.org/1999/xhtml", "link");
      link.id = linkId;
      link.setAttribute("rel", "stylesheet");
      link.setAttribute("href", href);
      doc.documentElement.appendChild(link);
    }
  }

  public renderShell(container: HTMLElement, explicitDoc?: Document): void {
    const doc = explicitDoc ?? container.ownerDocument;
    if (!doc) return;
    this.ensureStylesheet(container, doc);
    if (container.querySelector(".cr-root")) {
      return;
    }
    container.replaceChildren();
    const loading = doc.createElementNS("http://www.w3.org/1999/xhtml", "div");
    loading.className = "cr-empty";
    loading.textContent = "正在加载 Co-Reader 伴读面板...";
    container.appendChild(loading);
  }

  public async mount(
    container: HTMLElement,
    item: Zotero.Item,
    explicitDoc?: Document,
    tabType?: string,
  ): Promise<void> {
    const doc = explicitDoc ?? container.ownerDocument;
    if (!doc) return;
    this.ensureStylesheet(container, doc);

    this.unmount(container);
    const rev = this.revisions.get(container);
    try {
      const attachment = await this.resolveAttachment(item, tabType);
      if (this.revisions.get(container) !== rev) return;
      const attachmentKey = attachment?.key;
      if (!attachmentKey || !attachment) {
        container.replaceChildren();
        const empty = doc.createElementNS(
          "http://www.w3.org/1999/xhtml",
          "div",
        );
        empty.className = "cr-empty";
        empty.textContent = "请选择一篇包含 PDF 附件的文献或在 PDF 阅读器中打开。";
        container.appendChild(empty);
        return;
      }

      this.mounts.set(container, { key: attachmentKey, item: attachment });
      const store = await this.storage.load(attachmentKey);
      if (this.revisions.get(container) !== rev) return;
      const reader = getActiveReaderByAttachmentKey(attachmentKey, attachment);
      if (reader) {
        this.pinManager.setPins(attachmentKey, store.pins, reader);
        this.pinManager.attachObserver(reader, attachmentKey);
      }
      await this.renderIntoContainer(container, attachmentKey, attachment);
    } catch (err) {
      if (this.revisions.get(container) !== rev) return;
      this.unmount(container);
      Zotero.logError(err as Error);
      container.replaceChildren();
      const errBox = doc.createElementNS(
        "http://www.w3.org/1999/xhtml",
        "div",
      ) as HTMLElement;
      errBox.className = "cr-empty";
      errBox.style.color = "#dc2626";
      errBox.textContent = `Co-Reader 加载出错：${err instanceof Error ? err.message : String(err)}`;
      container.appendChild(errBox);
    }
  }

  private safeGetItemByKey(attachmentKey: string): Zotero.Item | null {
    return safeGetZoteroItemByKey(attachmentKey);
  }

  private async resolveAttachment(
    item: Zotero.Item,
    tabType?: string,
  ): Promise<Zotero.Item | null> {
    if (!item) return null;

    // When rendered inside a PDF reader tab, prefer the exact attachment opened in that tab
    // (handles papers with multiple PDF attachments, e.g. original + translated PDF).
    if (tabType === "reader") {
      const activeReader = getSelectedTabReader();
      if (activeReader) {
        const rItem = safeGetZoteroItem(activeReader.itemID);
        if (
          rItem &&
          (rItem.id === item.id ||
            rItem.parentItemID === item.id ||
            (item.parentItemID && rItem.parentItemID === item.parentItemID))
        ) {
          return rItem;
        }
      }
    }

    if (item.isPDFAttachment?.() || item.isAttachment?.()) {
      return item;
    }
    if (typeof item.getBestAttachment === "function") {
      const best = await item.getBestAttachment();
      if (best) return best;
    }
    return item;
  }

  private refreshAll() {
    for (const key of new Set(Array.from(this.mounts.values(), entry => entry.key))) {
      this.rerenderIfMounted(key);
    }
  }

  private updateStatus(key: string, text: string) {
    this.statusByKey.set(key, text);
    for (const [host, entry] of this.mounts) {
      if (entry.key !== key) continue;
      const label = host.querySelector(".cr-status");
      if (label) label.textContent = text;
    }
  }

  private async manageIndex(doc: Document, profile: ApiProfile, store: DocumentStoreData,
    options: ModelOptions, item: Zotero.Item, action: IndexAction) {
    const key = store.attachmentKey;
    if (this.activeAbort.has(key)) return;
    const abort = createAbortController();
    try {
      if (!confirmIndexAction(doc, profile, store, item, action)) return;
      this.activeAbort.set(key, abort);
      this.rerenderIfMounted(key);
      const message = await runIndexAction({
        profile, store, options, item, action, pages: this.storePages, signal: abort.signal,
        save: () => this.storage.save(store), status: text => this.updateStatus(key, text),
      });
      this.statusByKey.set(key, message);
    } catch (error) {
      this.statusByKey.set(key, abort.signal.aborted ?
        "已停止等待。服务商可能已完成操作，请核实云端记录。" :
        "文件检索操作失败。" + (error instanceof Error ? error.message : String(error)));
    } finally {
      if (this.activeAbort.get(key) === abort) this.activeAbort.delete(key);
      this.rerenderIfMounted(key);
    }
  }

  private rerenderIfMounted(attachmentKey: string): void {
    for (const [container, binding] of this.mounts) {
      if (binding.key === attachmentKey && container.isConnected) {
        void this.renderIntoContainer(container, attachmentKey, binding.item);
      }
    }
  }

  private async renderIntoContainer(
    container: HTMLElement,
    attachmentKey: string,
    sourceItem?: Zotero.Item,
  ): Promise<void> {
    const doc = container.ownerDocument;
    const binding = this.mounts.get(container);
    if (!doc || !binding || binding.key !== attachmentKey) return;
    const htmlEl = <K extends keyof HTMLElementTagNameMap>(tag: K) =>
      doc.createElementNS("http://www.w3.org/1999/xhtml", tag) as HTMLElementTagNameMap[K];

    const store = await this.storage.load(attachmentKey);
    const session = this.getActiveSession(store);
    if (this.mounts.get(container) !== binding) return;
    const floating = this.windows.get(attachmentKey);
    const detached = container.id === "cr-window";
    if (!detached && floating && !floating.closed) {
      const bring = htmlEl("button");
      bring.className = "cr-btn";
      bring.textContent = "显示独立窗口";
      bring.onclick = () => floating.focus();
      const dock = htmlEl("button");
      dock.className = "cr-btn";
      dock.textContent = "收回侧栏";
      dock.onclick = () => floating.close();
      container.replaceChildren(bring, dock);
      return;
    }
    const settings = loadSettings();
    const draft = this.getDraft(attachmentKey);
    const reader =
      getActiveReaderByAttachmentKey(attachmentKey, sourceItem);
    const busy = this.activeAbort.has(attachmentKey);
    const isGenerating = this.streamingText.has(attachmentKey);
    const liveStream = this.streamingText.get(attachmentKey) ?? "";

    const { profile, model } = getActiveProfileAndModel();
    const options = profile ? modelOptions(session, profile, model) : {};
    const tools = buildPdfToolDefinitions(pdfPermissions({
      allowPdfRead: Boolean(reader && settings.allowPdfRead),
      allowPdfScreenshot: settings.allowPdfScreenshot,
    }, options));
    const settingsCurrent = () => {
      const current = loadSettings();
      const active = getActiveProfileAndModel();
      if (active.profile?.id === profile?.id && active.profile?.baseUrl === profile?.baseUrl &&
          active.profile?.scopeId === profile?.scopeId && active.profile?.apiKey === profile?.apiKey &&
          active.profile?.protocol === profile?.protocol && active.model === model &&
          current.allowPdfRead === settings.allowPdfRead && current.allowPdfScreenshot === settings.allowPdfScreenshot &&
          this.mounts.get(container) === binding && session.id === store.activeSessionId) return true;
      this.statusByKey.set(attachmentKey, "设置已变更，请核对模型和权限后重试。");
      this.rerenderIfMounted(attachmentKey);
      return false;
    };
    const estimate = estimateSessionContext({
      session,
      systemPrompt: settings.systemPrompt,
      draftText: draft.text,
      draftQuotes: draft.quotes,
      draftImages: draft.images,
      tools,
    });

    container.replaceChildren();
    const root = htmlEl("div");
    root.className = "cr-root";
    const openLink = (event: MouseEvent) => {
      const link = (event.target as Element | null)?.closest?.("a");
      if (!link) return;
      event.preventDefault();
      event.stopPropagation();
      const target = webSource(link.getAttribute("href"));
      if (event.isTrusted && event.button <= 1 && target?.kind === "web") Zotero.launchURL(target.url);
    };
    root.addEventListener("click", openLink);
    root.addEventListener("auxclick", openLink);

    // 1. Header: Session selector + New/Delete + Model switcher
    const header = htmlEl("div");
    header.className = "cr-header";

    const sessSelect = htmlEl("select");
    sessSelect.className = "cr-session-select";
    for (const s of store.sessions) {
      const opt = htmlEl("option");
      opt.value = s.id;
      opt.textContent = `${s.title} (${s.turns.length})`;
      opt.selected = s.id === session.id;
      sessSelect.appendChild(opt);
    }
    sessSelect.addEventListener("change", async () => {
      store.activeSessionId = sessSelect.value;
      await this.storage.save(store);
      this.rerenderIfMounted(attachmentKey);
    });

    const newBtn = htmlEl("button");
    newBtn.className = "cr-btn";
    newBtn.textContent = "+ 新对话";
    newBtn.addEventListener("click", async () => {
      const next = createEmptySession(
        attachmentKey,
        `对话 ${store.sessions.length + 1}`,
        settings.defaultContextBudget,
      );
      store.sessions.unshift(next);
      store.activeSessionId = next.id;
      await this.storage.save(store);
      this.rerenderIfMounted(attachmentKey);
    });

    const clearBtn = htmlEl("button");
    clearBtn.className = "cr-btn cr-btn-danger";
    clearBtn.textContent = "清空";
    clearBtn.title = "清空当前会话消息";
    clearBtn.addEventListener("click", async () => {
      if (!doc.defaultView?.confirm("清空本对话的消息、摘要和大头针？此操作无法撤销。")) return;
      this.pinManager.cancelManualPinPlacement();
      store.pins = store.pins.filter(pin => pin.sessionId !== session.id);
      this.pinManager.setPins(attachmentKey, store.pins, reader);
      session.usageStats = createEmptySession(attachmentKey).usageStats;
      session.turns = [];
      session.summary = "";
      session.summarizedTurnCount = 0;
      session.updatedAt = Date.now();
      await this.storage.save(store);
      this.rerenderIfMounted(attachmentKey);
    });

    const pop = htmlEl("button");
    pop.className = "cr-btn";
    pop.textContent = detached ? "收回侧栏" : "独立窗口";
    if (!detached) {
      pop.title = "点击打开独立窗口，或拖动此按钮到论文旁边松开";
      let start: { x: number; y: number } | undefined;
      pop.onpointerdown = (raw) => {
        const event = raw as PointerEvent;
        if (event.button !== 0) return;
        pop.setPointerCapture(event.pointerId);
        start = { x: event.screenX, y: event.screenY };
      };
      pop.onpointercancel = () => { start = undefined; };
      pop.onpointerup = (raw) => {
        const event = raw as PointerEvent;
        const origin = start;
        start = undefined;
        if (!origin || Math.hypot(event.screenX - origin.x, event.screenY - origin.y) < 8) return;
        const screen = doc.defaultView!.screen as Screen & { availLeft?: number; availTop?: number };
        const left = screen.availLeft ?? 0;
        const top = screen.availTop ?? 0;
        this.detach(attachmentKey, binding.item, {
          x: Math.round(Math.max(left, Math.min(event.screenX - 50, left + screen.availWidth - 510))),
          y: Math.round(Math.max(top, Math.min(event.screenY - 20, top + screen.availHeight - 760))),
        });
      };
    }
    pop.onclick = () => {
      if (detached) doc.defaultView?.close();
      else this.detach(attachmentKey, binding.item);
    };
    sessSelect.disabled = newBtn.disabled = clearBtn.disabled = busy;
    header.append(sessSelect, newBtn, pop, clearBtn);
    root.appendChild(header);

    // 2. Toolbar row: Model select + PDF read / screenshot toggles
    const toolbar = htmlEl("div");
    toolbar.className = "cr-toolbar-row";

    const modelSelect = htmlEl("select");
    modelSelect.className = "cr-budget-select";
    modelSelect.title = "切换当前模型";
    if (!profile) {
      const opt = htmlEl("option");
      opt.value = "";
      opt.textContent = "未配置 API（请打开设置）";
      modelSelect.appendChild(opt);
    } else {
      for (const provider of settings.profiles) {
        for (const m of provider.models) {
          const opt = htmlEl("option");
          opt.value = JSON.stringify([provider.id, m]);
          opt.textContent = `${provider.name}: ${m}`;
          opt.selected = provider.id === profile.id && m === model;
          modelSelect.appendChild(opt);
        }
      }
      modelSelect.disabled = busy;
      modelSelect.addEventListener("change", () => {
        const [activeProfileId, activeModel] = JSON.parse(modelSelect.value);
        saveSettings({ activeProfileId, activeModel });
      });
    }

    const mkToggle = (
      label: string,
      checked: boolean,
      onChange: (val: boolean) => void,
    ) => {
      const wrap = htmlEl("label");
      wrap.className = "cr-toggle";
      const cb = htmlEl("input");
      cb.type = "checkbox";
      cb.checked = checked;
      cb.disabled = busy;
      cb.addEventListener("change", () => {
        onChange(cb.checked);
      });
      const txt = htmlEl("span");
      txt.textContent = label;
      wrap.append(cb, txt);
      return wrap;
    };

    toolbar.append(
      modelSelect,
      mkToggle("查阅PDF", settings.allowPdfRead, (v) =>
        saveSettings({ allowPdfRead: v }),
      ),
      mkToggle("AI截图", settings.allowPdfScreenshot, (v) =>
        saveSettings({ allowPdfScreenshot: v }),
      ),
    );
    root.appendChild(toolbar);

    // 3. Context budget & cache hit bar
    const ctxBar = htmlEl("div");
    ctxBar.className = "cr-context-bar";
    const ctxInfo = htmlEl("span");
    const cacheStr =
      estimate.cacheHitRate !== null
        ? ` | 缓存命中 ${(estimate.cacheHitRate * 100).toFixed(0)}%${estimate.partialCacheStats ? " (部分请求)" : ""}`
        : "";
    ctxInfo.textContent = `上下文 ~${estimate.totalTokens.toLocaleString()} / ${estimate.budget.toLocaleString()} tok (${Math.round(estimate.utilization * 100)}%)${cacheStr}`;

    const budgetSelect = htmlEl("select");
    budgetSelect.className = "cr-budget-select";
    budgetSelect.title = "调整当前会话上下文上限";
    for (const val of Array.from(new Set([16000, 32000, 64000, 128000, 256000, session.contextBudget])).sort((a,b) => a-b)) {
      const opt = htmlEl("option");
      opt.value = String(val);
      opt.textContent = `${val / 1000}K`;
      opt.selected = session.contextBudget === val;
      budgetSelect.appendChild(opt);
    }
    budgetSelect.addEventListener("change", async () => {
      session.contextBudget = Number(budgetSelect.value) || 32000;
      await this.storage.save(store);
      this.rerenderIfMounted(attachmentKey);
    });

    ctxBar.append(ctxInfo, budgetSelect);
    budgetSelect.disabled = busy;
    root.appendChild(ctxBar);
    const state = this.panelState.get(attachmentKey) ?? { open: false, advanced: false, scroll: 0 };
    this.panelState.set(attachmentKey, state);
    if (profile && model) {
      const panel = generationControls(doc, {
        profile, options, busy, isPdf: binding.item.isPDFAttachment(),
        index: currentIndex(store, profile), page: this.storePages.get(profileScope(profile)),
        save: () => this.storage.save(store),
        redraw: () => this.rerenderIfMounted(attachmentKey),
        onIndex: (action) => {
          if (settingsCurrent()) void this.manageIndex(doc, profile, store, options, binding.item, action);
        },
      });
      const advanced = panel.querySelector("details")!;
      panel.open = state.open;
      advanced.open = state.advanced;
      panel.ontoggle = () => { if (panel.isConnected) state.open = panel.open; };
      advanced.ontoggle = () => { if (advanced.isConnected) state.advanced = advanced.open; };
      panel.onscroll = () => { if (panel.isConnected) state.scroll = panel.scrollTop; };
      root.appendChild(panel);
    }

    // 4. Messages list
    const msgList = htmlEl("div");
    msgList.className = "cr-messages";

    if (session.turns.length === 0 && !liveStream) {
      const empty = htmlEl("div");
      empty.className = "cr-empty";
      empty.textContent =
        "在左侧 PDF 中划词点击「💬 引用到 AI」、框选图表截图，或直接在此提问。开启「查阅PDF」后，AI 会自主翻页核对原文。";
      msgList.appendChild(empty);
    } else {
      for (let idx = 0; idx < session.turns.length; idx++) {
        const turn = session.turns[idx];
        const prevUserTurn =
          turn.role === "assistant" && idx > 0 && session.turns[idx - 1].role === "user"
            ? session.turns[idx - 1]
            : undefined;
        msgList.appendChild(
          this.buildTurnElement({
            doc,
            turn,
            prevUserTurn,
            store,
            attachmentKey,
            reader,
            sourceItem,
          }),
        );
      }
      if (isGenerating) {
        const streamingCard = htmlEl("div");
        streamingCard.className = "cr-msg is-assistant cr-stream";
        const body = htmlEl("div");
        body.className = "cr-msg-body";
        setHtmlContent(body, renderMarkdownWithMath(liveStream), liveStream);
        streamingCard.appendChild(body);
        msgList.appendChild(streamingCard);
      }
    }

    root.appendChild(msgList);

    // 5. Status bar
    const statusText = this.statusByKey.get(attachmentKey) ?? "";
    if (statusText || busy) {
      const statusEl = htmlEl("div");
      statusEl.className = "cr-status";
      statusEl.setAttribute("role", "status");
      statusEl.textContent = statusText;
      root.appendChild(statusEl);
    }

    // 6. Composer (draft quotes, draft images, textarea, paste support, send/stop)
    const composer = htmlEl("div");
    composer.className = "cr-composer";

    if (draft.quotes.length > 0) {
      const qList = htmlEl("div");
      qList.className = "cr-quote-list";
      for (const q of draft.quotes) {
        const chip = htmlEl("span");
        chip.className = "cr-quote-chip";

        const pTag = htmlEl("strong");
        pTag.textContent = `P.${q.pageNumber}`;
        const txt = htmlEl("span");
        txt.className = "cr-quote-text";
        txt.textContent = q.text;
        txt.title = q.text;

        const rm = htmlEl("button");
        rm.className = "cr-mini-btn";
        rm.textContent = "×";
        rm.addEventListener("click", () => {
          draft.quotes = draft.quotes.filter((x) => x.id !== q.id);
          this.rerenderIfMounted(attachmentKey);
        });

        chip.append(pTag, txt, rm);
        qList.appendChild(chip);
      }
      composer.appendChild(qList);
    }

    if (draft.images.length > 0) {
      const imgList = htmlEl("div");
      imgList.className = "cr-image-list";
      for (const img of draft.images) {
        const thumb = htmlEl("div");
        thumb.className = "cr-thumb";
        const el = htmlEl("img");
        el.src = img.dataUrl;
        el.title = img.label || "截图附件";
        const rm = htmlEl("button");
        rm.className = "cr-thumb-rm";
        rm.textContent = "×";
        rm.addEventListener("click", () => {
          draft.images = draft.images.filter((x) => x.id !== img.id);
          this.rerenderIfMounted(attachmentKey);
        });
        thumb.append(el, rm);
        imgList.appendChild(thumb);
      }
      composer.appendChild(imgList);
    }

    const send = (retry = false) => {
      if (settingsCurrent()) void this.handleSend(attachmentKey, sourceItem, retry);
    };
    const textarea = htmlEl("textarea");
    textarea.className = "cr-textarea";
    textarea.placeholder =
      "向 Co-Reader 提问（Ctrl+Enter 发送，支持 Ctrl+V 直接粘贴截图）...";
    textarea.value = draft.text;
    textarea.addEventListener("input", () => {
      draft.text = textarea.value;
    });
    textarea.addEventListener("keydown", (rawEv: Event) => {
      const ev = rawEv as KeyboardEvent;
      if ((ev.ctrlKey || ev.metaKey) && ev.key === "Enter") {
        ev.preventDefault();
        send();
      }
    });
    textarea.addEventListener("paste", (ev: ClipboardEvent) => {
      const items = ev.clipboardData?.items;
      if (!items) return;
      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        if (item.type.startsWith("image/")) {
          const file = item.getAsFile();
          if (!file) continue;
          const fr = createFileReader(doc);
          fr.onload = () => {
            if (typeof fr.result === "string") {
              this.addImageToDraft(attachmentKey, {
                id: createId("img"),
                dataUrl: fr.result,
                mimeType: item.type,
                label: "剪贴板图片",
              });
            }
          };
          fr.readAsDataURL(file);
        }
      }
    });
    const quick = htmlEl("div");
    quick.className = "cr-quick";
    for (const [name, prompt] of [
      ["翻译", "请逐段翻译所引原文为中文，保留术语原文和公式。"],
      ["解读", "请解释所引内容的概念、假设和推导，用一个例子说明。"],
      ["精读", "请核对论文，按研究问题、方法、关键结果、局限总结，并标注证据页码。"],
      ["审稿", "请核对实验设计、基线与消融，区分已验证的结论和推测，标注页码。"],
      ...(profile && searchEnabled(resolveOptions(profile, options)) ? [
        ["查证", "请用已开启的检索工具核对论文中的关键主张。分列原文证据、外部资料和仍不能确认的部分，附上可追溯的来源。"],
      ] : []),
    ]) {
      const button = htmlEl("button");
      button.className = "cr-mini-btn";
      button.textContent = name;
      button.title = prompt;
      button.onclick = () => {
        draft.text = textarea.value = [textarea.value, prompt].filter(Boolean).join("\n");
        textarea.focus();
      };
      quick.appendChild(button);
    }
    if (session.turns.length) {
      const exportBtn = htmlEl("button");
      exportBtn.className = "cr-mini-btn";
      exportBtn.textContent = "复制对话 MD";
      exportBtn.title = "复制整个对话为 Markdown，附原文页码链接，不含图片和工具日志";
      exportBtn.onclick = () => {
        Zotero.Utilities.Internal.copyTextToClipboard(sessionMarkdown(session, binding.item));
        exportBtn.textContent = "已复制";
      };
      quick.appendChild(exportBtn);
    }
    composer.append(quick, textarea);

    const actions = htmlEl("div");
    actions.className = "cr-composer-actions";

    const leftBtns = htmlEl("div");
    leftBtns.style.display = "flex";
    leftBtns.style.gap = "4px";

    const snipBtn = htmlEl("button");
    snipBtn.className = "cr-btn";
    snipBtn.textContent = "✂️ 框选截图";
    snipBtn.disabled = !reader;
    snipBtn.addEventListener("click", () => {
      const liveReader =
        getActiveReaderByAttachmentKey(attachmentKey, sourceItem);
      if (!liveReader) {
        this.statusByKey.set(attachmentKey, "请先在阅读器标签页中打开 PDF。");
        this.rerenderIfMounted(attachmentKey);
        return;
      }
      startInteractiveSnip(liveReader, (img) => {
        this.addImageToDraft(attachmentKey, img);
        showReaderToast(
          liveReader,
          `已框选第 ${img.pageNumber ?? ""} 页区域并添加到 Co-Reader`,
        );
      });
    });

    const fullPageBtn = htmlEl("button");
    fullPageBtn.className = "cr-btn";
    fullPageBtn.textContent = "🖼️ 整页";
    fullPageBtn.disabled = !reader;
    fullPageBtn.addEventListener("click", async () => {
      const liveReader =
        getActiveReaderByAttachmentKey(attachmentKey, sourceItem);
      if (!liveReader) {
        this.statusByKey.set(attachmentKey, "请先在阅读器标签页中打开 PDF。");
        this.rerenderIfMounted(attachmentKey);
        return;
      }
      try {
        const img = await captureCurrentPageAttachment(liveReader);
        this.addImageToDraft(attachmentKey, img);
        showReaderToast(
          liveReader,
          `已截取第 ${img.pageNumber ?? ""} 页并添加到 Co-Reader`,
        );
      } catch (err) {
        this.statusByKey.set(
          attachmentKey,
          `截图失败: ${err instanceof Error ? err.message : String(err)}`,
        );
        this.rerenderIfMounted(attachmentKey);
      }
    });

    const pinBtn = htmlEl("button");
    pinBtn.className = "cr-btn";
    pinBtn.textContent = "📌 钉住";
    pinBtn.title = "在 PDF 页面上点击放置大头针，关联当前会话最新一条消息";
    pinBtn.disabled = !reader;
    pinBtn.addEventListener("click", () => {
      const liveReader =
        getActiveReaderByAttachmentKey(attachmentKey, sourceItem);
      if (!liveReader) {
        this.statusByKey.set(attachmentKey, "请先在阅读器标签页中打开 PDF。");
        this.rerenderIfMounted(attachmentKey);
        return;
      }
      void this.startManualPinPlacement(attachmentKey, liveReader);
    });

    leftBtns.append(snipBtn, fullPageBtn, pinBtn);

    if (!busy && session.turns[session.turns.length - 1]?.role === "user") {
      const retry = htmlEl("button");
      retry.className = "cr-btn";
      retry.textContent = "重试上题";
      retry.title = "用当前模型重新回答上次提问，保留输入框草稿";
      retry.onclick = () => send(true);
      leftBtns.appendChild(retry);
    }
    const sendBtn = htmlEl("button");
    sendBtn.className = busy ? "cr-btn cr-btn-danger" : "cr-btn cr-btn-primary";
    sendBtn.textContent = busy ? "停止" : "发送";
    sendBtn.addEventListener("click", () => {
      if (busy) {
        this.activeAbort.get(attachmentKey)?.abort();
      } else {
        send();
      }
    });

    actions.append(leftBtns, sendBtn);
    composer.appendChild(actions);
    root.appendChild(composer);

    container.appendChild(root);

    const panel = root.querySelector<HTMLElement>(".cr-generation");
    if (panel && state.open) panel.scrollTop = state.scroll;
    msgList.scrollTop = msgList.scrollHeight;
  }

  private buildTurnElement(params: {
    doc: Document;
    turn: ChatTurn;
    prevUserTurn?: ChatTurn;
    store: DocumentStoreData;
    attachmentKey: string;
    reader: any;
    sourceItem?: Zotero.Item;
  }): HTMLElement {
    const { doc, turn, prevUserTurn, store, attachmentKey, reader, sourceItem } =
      params;
    const htmlEl = <K extends keyof HTMLElementTagNameMap>(tag: K) =>
      doc.createElementNS("http://www.w3.org/1999/xhtml", tag) as HTMLElementTagNameMap[K];

    const card = htmlEl("div");
    card.className = `cr-msg ${turn.role === "user" ? "is-user" : "is-assistant"}`;
    card.dataset.msgId = turn.id;

    // Header
    const head = htmlEl("div");
    head.className = "cr-msg-head";
    const roleLabel = htmlEl("span");
    roleLabel.textContent =
      turn.role === "user" ? "你" : "Co-Reader AI";

    const actWrap = htmlEl("div");
    actWrap.className = "cr-msg-actions";

    if (reader) {
      const pinBtn = htmlEl("button");
      pinBtn.className = "cr-mini-btn";
      pinBtn.textContent = "📌 钉到原文";
      pinBtn.title = "在 PDF 页面上点击放置大头针与此消息关联";
      pinBtn.addEventListener("click", () => {
        void this.startManualPinPlacement(attachmentKey, reader, turn.id);
      });
      actWrap.appendChild(pinBtn);
    }

    const copy = htmlEl("button");
    copy.className = "cr-mini-btn";
    copy.textContent = "复制";
    copy.onclick = () => {
      Zotero.Utilities.Internal.copyTextToClipboard(answerMarkdown(turn));
      copy.textContent = "已复制";
    };
    actWrap.appendChild(copy);
    if (turn.role === "assistant") {
      const saveNoteBtn = htmlEl("button");
      saveNoteBtn.className = "cr-mini-btn";
      saveNoteBtn.textContent = "📝 存为笔记";
      saveNoteBtn.title = "将此条回答保存为 Zotero 原生子笔记（支持云同步）";
      saveNoteBtn.addEventListener("click", async () => {
        try {
          const attachmentItem =
            sourceItem ?? this.safeGetItemByKey(attachmentKey);
          if (!attachmentItem) return;
          await saveTurnAsZoteroNote({
            attachmentItem,
            assistantTurn: turn,
            userTurn: prevUserTurn,
          });
          saveNoteBtn.textContent = "✓ 已存笔记";
        } catch (err) {
          this.statusByKey.set(
            attachmentKey,
            `保存笔记失败: ${err instanceof Error ? err.message : String(err)}`,
          );
          this.rerenderIfMounted(attachmentKey);
        }
      });
      actWrap.appendChild(saveNoteBtn);
    }

    head.append(roleLabel, actWrap);
    card.appendChild(head);

    // Linked pins
    const linkedPins = store.pins.filter((p) => p.messageId === turn.id);
    if (linkedPins.length > 0) {
      const pinList = htmlEl("div");
      pinList.className = "cr-pin-list";
      for (const pin of linkedPins) {
        const badge = htmlEl("button");
        badge.className = "cr-pin-badge";
        badge.textContent = `📌 P.${pin.pageNumber}`;
        badge.title = "点击跳转至 PDF 大头针位置";
        badge.addEventListener("click", () => {
          if (!reader) return;
          navigateReaderToPage(reader, pin.pageNumber, pin.y);
          this.pinManager.highlightPin(reader, pin.id);
        });
        pinList.appendChild(badge);
      }
      card.appendChild(pinList);
    }

    // Quotes attached to user turn
    if (turn.quotes && turn.quotes.length > 0) {
      const qList = htmlEl("div");
      qList.className = "cr-quote-list";
      for (const q of turn.quotes) {
        const chip = htmlEl("button");
        chip.className = "cr-quote-chip";
        chip.style.cursor = "pointer";
        chip.textContent = `[P.${q.pageNumber}] ${q.text.slice(0, 60)}${q.text.length > 60 ? "..." : ""}`;
        chip.title = q.text;
        chip.addEventListener("click", () => {
          if (reader) navigateReaderToPage(reader, q.pageNumber);
        });
        qList.appendChild(chip);
      }
      card.appendChild(qList);
    }

    // Images attached to user turn
    if (turn.images && turn.images.length > 0) {
      const imgList = htmlEl("div");
      imgList.className = "cr-image-list";
      for (const img of turn.images) {
        const wrap = htmlEl("div");
        wrap.className = "cr-thumb";
        const el = htmlEl("img");
        el.src = img.dataUrl;
        el.title = img.label || "附图";
        wrap.appendChild(el);
        imgList.appendChild(wrap);
      }
      card.appendChild(imgList);
    }

    // Collapsible tool call log for assistant turns
    if (turn.toolCalls && turn.toolCalls.length > 0) {
      const details = htmlEl("details");
      details.className = "cr-tool-details";
      const summary = htmlEl("summary");
      const names = { web: "联网", file: "文件", pdf: "PDF" };
      const counts = (["web", "file", "pdf"] as const).map(origin => {
        const count = turn.toolCalls!.filter(call => (call.origin ?? "pdf") === origin).length;
        return count ? names[origin] + " " + count : "";
      });
      summary.textContent = "查阅记录 · " + counts.filter(Boolean).join(" · ");
      details.appendChild(summary);

      for (const tc of turn.toolCalls) {
        const item = htmlEl("div");
        item.className = "cr-tool-item";
        item.textContent = [tc.name, tc.pageNumber && "[P." + tc.pageNumber + "]", tc.argumentsJson].filter(Boolean).join(" · ");
        const excerpt = htmlEl("div");
        excerpt.textContent = tc.resultText;
        item.appendChild(excerpt);
        for (const source of tc.sources ?? []) {
          if (source.kind === "file") {
            const filename = htmlEl("div");
            filename.textContent = source.title;
            item.appendChild(filename);
          } else {
            const link = webSource(source.url, source.title);
            if (link?.kind !== "web") continue;
            const anchor = htmlEl("a");
            anchor.textContent = link.title;
            anchor.href = link.url;
            anchor.title = link.url;
            item.appendChild(anchor);
          }
        }
        if (tc.imageDataUrl) {
          const img = htmlEl("img");
          img.src = tc.imageDataUrl;
          img.style.maxWidth = "140px";
          img.style.display = "block";
          img.style.marginTop = "4px";
          item.appendChild(img);
        }
        details.appendChild(item);
      }
      card.appendChild(details);
    }

    // Body (Markdown + KaTeX + clickable [P.n] citations)
    const body = htmlEl("div");
    body.className = "cr-msg-body";
    const markdown = answerMarkdown(turn);
    setHtmlContent(body, renderMarkdownWithMath(markdown), markdown);
    body.querySelectorAll<HTMLButtonElement>(".cr-page-cite").forEach((btn) => {
      btn.addEventListener("click", () => {
        const page = Number(btn.dataset.page || 0);
        if (page > 0 && reader) {
          navigateReaderToPage(reader, page);
        }
      });
    });
    card.appendChild(body);
    if (turn.model) {
      const meta = htmlEl("small");
      meta.className = "cr-response-meta";
      const usage = turn.usage;
      meta.textContent = [
        turn.model, turn.protocol === "responses" ? "Responses" : "Chat",
        usage && "输入 " + usage.promptTokens + " / 输出 " + usage.completionTokens,
        usage?.reasoningTokens && "含推理 " + usage.reasoningTokens,
      ].filter(Boolean).join(" · ");
      card.appendChild(meta);
    }

    return card;
  }

  private async handleSend(
    attachmentKey: string,
    sourceItem?: Zotero.Item,
    retry = false,
  ): Promise<void> {
    if (this.activeAbort.has(attachmentKey)) return;

    const draft = this.getDraft(attachmentKey);
    const trimmed = draft.text.trim();
    if (!retry && !trimmed && draft.quotes.length === 0 && draft.images.length === 0) {
      return;
    }

    const { profile, model } = getActiveProfileAndModel();
    if (!profile || !model) {
      this.statusByKey.set(
        attachmentKey,
        "请先在「Zotero 设置 → Co-Reader 伴读设置」中配置 API 供应商与模型。",
      );
      this.rerenderIfMounted(attachmentKey);
      return;
    }

    const settings = loadSettings();
    const store = await this.storage.load(attachmentKey);
    const session = this.getActiveSession(store);
    const reader =
      getActiveReaderByAttachmentKey(attachmentKey, sourceItem);

    if (this.activeAbort.has(attachmentKey)) return;
    const generation = resolveOptions(profile, modelOptions(session, profile, model));
    try {
      validateOptions(generation);
      validateIndex(store, profile, generation);
    } catch (error) {
      this.statusByKey.set(attachmentKey, error instanceof Error ? error.message : String(error));
      this.rerenderIfMounted(attachmentKey);
      return;
    }
    if (retry && session.turns[session.turns.length - 1]?.role !== "user") return;
    const state = this.panelState.get(attachmentKey);
    if (state) state.open = false;
    if (!retry) {
      const userTurn: ChatTurn = {
        id: createId("msg"),
        role: "user",
        content: trimmed || "请帮我分析以上引用/截图内容。",
        quotes: draft.quotes.length ? [...draft.quotes] : undefined,
        images: draft.images.length ? [...draft.images] : undefined,
        createdAt: Date.now(),
      };

      // Auto-title first turn
      if (session.turns.length === 0 && trimmed) {
        session.title = trimmed.replace(/\s+/g, " ").slice(0, 18);
      }

      // Auto-pin on current PDF page when enabled
      if (settings.autoPinOnSend && reader) {
        const pinPage =
          userTurn.quotes?.[0]?.pageNumber ??
          userTurn.images?.[0]?.pageNumber ??
          getCurrentPageNumber(reader);
        const pin: PinAnchor = {
          id: createId("pin"),
          messageId: userTurn.id,
          sessionId: session.id,
          pageNumber: pinPage,
          x: 0.92,
          y: 0.12 + ((store.pins.filter((p) => p.pageNumber === pinPage).length * 0.08) % 0.72),
          label: userTurn.content.slice(0, 14),
          createdAt: Date.now(),
        };
        store.pins.push(pin);
        userTurn.pinIds = [pin.id];
        this.pinManager.setPins(attachmentKey, store.pins, reader);
      }

      session.turns.push(userTurn);
      session.updatedAt = Date.now();
      draft.text = "";
      draft.quotes = [];
      draft.images = [];
    }
    const abortController = createAbortController();
    this.activeAbort.set(attachmentKey, abortController);
    this.streamingText.set(attachmentKey, "");
    this.statusByKey.set(attachmentKey, "正在思考...");

    this.rerenderIfMounted(attachmentKey);

    try {
      await this.storage.save(store);
      const attachmentItem =
        sourceItem ?? this.safeGetItemByKey(attachmentKey);
      const documentMeta = attachmentItem
        ? buildDocumentMetadataText(attachmentItem, reader)
        : undefined;

      const pdfRuntime = createPdfToolRuntime({
        reader,
        signal: abortController.signal,
        allowPdfRead: Boolean(reader && settings.allowPdfRead),
        allowPdfScreenshot: Boolean(reader && settings.allowPdfScreenshot),
      });

      let framePending = false;
      const result = await runAgentTurn({
        profile,
        model,
        session,
        systemPrompt: settings.systemPrompt,
        documentMeta,
        pdfRuntime,
        signal: abortController.signal,
        onStatusChange: status => this.updateStatus(attachmentKey, status),
        onTextDelta: (acc) => {
          this.streamingText.set(attachmentKey, acc);
          if (framePending) return;
          framePending = true;
          getMainWindow().requestAnimationFrame(() => {
            framePending = false;
            if (this.activeAbort.get(attachmentKey) !== abortController) return;
            const text = this.streamingText.get(attachmentKey) ?? "";
            for (const [host, entry] of this.mounts) {
              if (entry.key !== attachmentKey) continue;
              const body = host.querySelector<HTMLElement>(".cr-stream .cr-msg-body");
              const list = host.querySelector<HTMLElement>(".cr-messages");
              if (!body || !list) continue;
              const follow = list.scrollHeight - list.clientHeight - list.scrollTop < 50;
              setHtmlContent(body, renderMarkdownWithMath(text), text);
              if (follow) list.scrollTop = list.scrollHeight;
            }
          });
        },
      });

      const assistantTurn: ChatTurn = {
        id: createId("msg"),
        role: "assistant",
        content: result.finalText || "(模型未返回文本)",
        sources: result.sources?.length ? result.sources : undefined,
        model,
        protocol: generation.protocol,
        toolCalls: result.toolCalls.length ? result.toolCalls : undefined,
        usage: result.aggregatedUsage,
        createdAt: Date.now(),
      };
      session.turns.push(assistantTurn);
      session.updatedAt = Date.now();

      // Update session usage & cache stats
      session.usageStats.totalRequests += result.requestCount;
      session.usageStats.usageReportedRequests += result.usageReportedCount;
      if (result.aggregatedUsage) {
        session.usageStats.totalPromptTokens += result.aggregatedUsage.promptTokens;
        session.usageStats.totalCompletionTokens +=
          result.aggregatedUsage.completionTokens;
        session.usageStats.totalCachedTokens +=
          result.aggregatedUsage.cachedTokens ?? 0;
      }

      await this.storage.save(store);
      this.statusByKey.set(attachmentKey, "");
    } catch (err) {
      this.statusByKey.set(
        attachmentKey,
        abortController.signal.aborted ? "已停止生成" : `生成失败: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      this.activeAbort.delete(attachmentKey);
      this.streamingText.delete(attachmentKey);
      this.rerenderIfMounted(attachmentKey);
    }
  }
}
