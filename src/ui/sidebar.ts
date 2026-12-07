import type {
  ChatSession,
  ChatTurn,
  DocumentStoreData,
  ImageAttachment,
  PinAnchor,
  QuoteRef,
} from "../types";
import {
  LocalDocumentStorage,
  createEmptySession,
  createId,
} from "../services/storage";
import { saveTurnAsZoteroNote } from "../services/zoteroNote";
import {
  buildPdfToolDefinitions,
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
  saveSettings,
} from "../utils/prefs";
import {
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
  private mountedContainers = new Map<string, HTMLElement>();
  private activeAbort = new Map<string, AbortController>();
  private streamingText = new Map<string, string>();
  private statusByKey = new Map<string, string>();
  private focusedMessageId: string | null = null;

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

  public async focusMessageFromPin(pin: PinAnchor): Promise<void> {
    const store = await this.storage.load(
      this.findAttachmentKeyForSession(pin.sessionId) ?? "",
    ).catch(() => null);
    if (store && store.activeSessionId !== pin.sessionId) {
      if (store.sessions.some((s) => s.id === pin.sessionId)) {
        store.activeSessionId = pin.sessionId;
        await this.storage.save(store);
      }
    }
    this.focusedMessageId = pin.messageId;
    for (const [key, container] of this.mountedContainers.entries()) {
      await this.renderIntoContainer(container, key);
      const target = container.querySelector<HTMLElement>(
        `[data-msg-id="${escapeCssAttrValue(pin.messageId)}"]`,
      );
      if (target) {
        target.scrollIntoView({ behavior: "smooth", block: "center" });
        target.classList.add("is-focused");
        container.ownerDocument?.defaultView?.setTimeout(() => {
          target.classList.remove("is-focused");
        }, 2200);
      }
    }
  }

  private findAttachmentKeyForSession(_sessionId: string): string | null {
    const first = this.mountedContainers.keys().next();
    return first.done ? null : first.value;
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

    try {
      const attachmentKey = await this.resolveAttachmentKey(item, tabType);
      if (!attachmentKey) {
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

      this.mountedContainers.set(attachmentKey, container);
      const store = await this.storage.load(attachmentKey);
      const reader = getActiveReaderByAttachmentKey(attachmentKey, item);
      if (reader) {
        this.pinManager.setPins(attachmentKey, store.pins, reader);
        this.pinManager.attachObserver(reader, attachmentKey);
      }
      await this.renderIntoContainer(container, attachmentKey, item);
    } catch (err) {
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

  private async resolveAttachmentKey(
    item: Zotero.Item,
    tabType?: string,
  ): Promise<string | null> {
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
          return rItem.key;
        }
      }
    }

    if (item.isPDFAttachment?.() || item.isAttachment?.()) {
      return item.key;
    }
    if (typeof item.getBestAttachment === "function") {
      const best = await item.getBestAttachment();
      if (best) return best.key;
    }
    return item.key;
  }

  private rerenderIfMounted(attachmentKey: string): void {
    const container = this.mountedContainers.get(attachmentKey);
    if (container && container.isConnected) {
      void this.renderIntoContainer(container, attachmentKey);
    }
  }

  private async renderIntoContainer(
    container: HTMLElement,
    attachmentKey: string,
    sourceItem?: Zotero.Item,
  ): Promise<void> {
    const doc = container.ownerDocument;
    if (!doc) return;
    const htmlEl = <K extends keyof HTMLElementTagNameMap>(tag: K) =>
      doc.createElementNS("http://www.w3.org/1999/xhtml", tag) as HTMLElementTagNameMap[K];

    const store = await this.storage.load(attachmentKey);
    const session = this.getActiveSession(store);
    const settings = loadSettings();
    const draft = this.getDraft(attachmentKey);
    const reader =
      getActiveReaderByAttachmentKey(attachmentKey, sourceItem) ??
      getSelectedTabReader();
    const isGenerating = this.activeAbort.has(attachmentKey);
    const liveStream = this.streamingText.get(attachmentKey) ?? "";

    const tools = buildPdfToolDefinitions({
      allowPdfRead: settings.allowPdfRead,
      allowPdfScreenshot: settings.allowPdfScreenshot,
    });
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
      session.turns = [];
      session.summary = "";
      session.summarizedTurnCount = 0;
      session.updatedAt = Date.now();
      await this.storage.save(store);
      this.rerenderIfMounted(attachmentKey);
    });

    header.append(sessSelect, newBtn, clearBtn);
    root.appendChild(header);

    // 2. Toolbar row: Model select + PDF read / screenshot toggles
    const toolbar = htmlEl("div");
    toolbar.className = "cr-toolbar-row";

    const { profile, model } = getActiveProfileAndModel();
    const modelSelect = htmlEl("select");
    modelSelect.className = "cr-budget-select";
    modelSelect.title = "切换当前模型";
    if (!profile) {
      const opt = htmlEl("option");
      opt.value = "";
      opt.textContent = "未配置 API（请打开设置）";
      modelSelect.appendChild(opt);
    } else {
      for (const m of profile.models) {
        const opt = htmlEl("option");
        opt.value = m;
        opt.textContent = `${profile.name}: ${m}`;
        opt.selected = m === model;
        modelSelect.appendChild(opt);
      }
      modelSelect.addEventListener("change", () => {
        saveSettings({ activeModel: modelSelect.value });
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
      cb.addEventListener("change", () => {
        onChange(cb.checked);
        this.rerenderIfMounted(attachmentKey);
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
    for (const val of [16000, 32000, 64000, 128000]) {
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
    root.appendChild(ctxBar);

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
      if (isGenerating && liveStream) {
        const streamingCard = htmlEl("div");
        streamingCard.className = "cr-msg is-assistant";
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
    if (statusText) {
      const statusEl = htmlEl("div");
      statusEl.className = "cr-status";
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
        void this.handleSend(attachmentKey, sourceItem);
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
    composer.appendChild(textarea);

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
        getActiveReaderByAttachmentKey(attachmentKey, sourceItem) ??
        getSelectedTabReader();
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
        getActiveReaderByAttachmentKey(attachmentKey, sourceItem) ??
        getSelectedTabReader();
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
        getActiveReaderByAttachmentKey(attachmentKey, sourceItem) ??
        getSelectedTabReader();
      if (!liveReader) {
        this.statusByKey.set(attachmentKey, "请先在阅读器标签页中打开 PDF。");
        this.rerenderIfMounted(attachmentKey);
        return;
      }
      void this.startManualPinPlacement(attachmentKey, liveReader);
    });

    leftBtns.append(snipBtn, fullPageBtn, pinBtn);

    const sendBtn = htmlEl("button");
    sendBtn.className = isGenerating ? "cr-btn cr-btn-danger" : "cr-btn cr-btn-primary";
    sendBtn.textContent = isGenerating ? "停止" : "发送";
    sendBtn.addEventListener("click", () => {
      if (isGenerating) {
        this.activeAbort.get(attachmentKey)?.abort();
      } else {
        void this.handleSend(attachmentKey, sourceItem);
      }
    });

    actions.append(leftBtns, sendBtn);
    composer.appendChild(actions);
    root.appendChild(composer);

    container.appendChild(root);

    // Scroll to bottom when not focusing a specific pin target
    if (!this.focusedMessageId) {
      msgList.scrollTop = msgList.scrollHeight;
    }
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
      summary.textContent = `📖 AI 查阅了 PDF（${turn.toolCalls.length} 次工具调用）`;
      details.appendChild(summary);

      for (const tc of turn.toolCalls) {
        const item = htmlEl("div");
        item.className = "cr-tool-item";
        item.textContent = `${tc.name}${tc.pageNumber ? ` [P.${tc.pageNumber}]` : ""}: ${tc.argumentsJson}`;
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
    setHtmlContent(body, renderMarkdownWithMath(turn.content), turn.content);
    body.querySelectorAll<HTMLButtonElement>(".cr-page-cite").forEach((btn) => {
      btn.addEventListener("click", () => {
        const page = Number(btn.dataset.page || 0);
        if (page > 0 && reader) {
          navigateReaderToPage(reader, page);
        }
      });
    });
    card.appendChild(body);

    return card;
  }

  private async handleSend(
    attachmentKey: string,
    sourceItem?: Zotero.Item,
  ): Promise<void> {
    if (this.activeAbort.has(attachmentKey)) return;

    const draft = this.getDraft(attachmentKey);
    const trimmed = draft.text.trim();
    if (!trimmed && draft.quotes.length === 0 && draft.images.length === 0) {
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
      getActiveReaderByAttachmentKey(attachmentKey, sourceItem) ??
      getSelectedTabReader();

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
    await this.storage.save(store);

    const abortController = createAbortController();
    this.activeAbort.set(attachmentKey, abortController);
    this.streamingText.set(attachmentKey, "");
    this.statusByKey.set(attachmentKey, "正在思考...");
    this.focusedMessageId = null;
    this.rerenderIfMounted(attachmentKey);

    try {
      const attachmentItem =
        sourceItem ?? this.safeGetItemByKey(attachmentKey);
      const documentMeta = attachmentItem
        ? buildDocumentMetadataText(attachmentItem, reader)
        : undefined;

      const pdfRuntime = createPdfToolRuntime({
        reader,
        allowPdfRead: Boolean(reader && settings.allowPdfRead),
        allowPdfScreenshot: Boolean(reader && settings.allowPdfScreenshot),
      });

      const result = await runAgentTurn({
        profile,
        model,
        session,
        systemPrompt: settings.systemPrompt,
        documentMeta,
        pdfRuntime,
        signal: abortController.signal,
        onStatusChange: (status) => {
          this.statusByKey.set(attachmentKey, status);
          this.rerenderIfMounted(attachmentKey);
        },
        onTextDelta: (acc) => {
          this.streamingText.set(attachmentKey, acc);
          this.rerenderIfMounted(attachmentKey);
        },
      });

      const assistantTurn: ChatTurn = {
        id: createId("msg"),
        role: "assistant",
        content: result.finalText || "(模型未返回文本)",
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
        `生成失败: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      this.activeAbort.delete(attachmentKey);
      this.streamingText.delete(attachmentKey);
      this.rerenderIfMounted(attachmentKey);
    }
  }
}
