import type { ImageAttachment, QuoteRef } from "../types";
import { createId } from "../services/storage";
import {
  captureCurrentPageAttachment,
  capturePdfRegionAsDataUrl,
  getCurrentPageNumber,
  getReaderDocument,
  safeGetZoteroItem,
  showReaderToast,
} from "./pdfBridge";
import { ensureReaderOverlayStyle } from "./pinOverlay";

export interface ReaderHookCallbacks {
  onQuoteToSidebar: (attachmentKey: string, quote: QuoteRef) => void;
  onImageToSidebar: (attachmentKey: string, image: ImageAttachment) => void;
  onRequestManualPin: (attachmentKey: string, reader: any) => void;
}

function getAttachmentKeyFromReader(reader: any): string | null {
  const item = safeGetZoteroItem(reader?.itemID);
  if (item?.key) return item.key;
  if (reader?.itemID) return String(reader.itemID);
  return null;
}

/**
 * Interactive drag-to-snip overlay on top of the Zotero PDF viewer iframe.
 */
export function startInteractiveSnip(
  reader: any,
  onCaptured: (image: ImageAttachment) => void,
): void {
  const doc = getReaderDocument(reader);
  if (!doc) {
    showReaderToast(reader, "PDF 视图尚未加载完成，请稍后再试。");
    return;
  }
  ensureReaderOverlayStyle(doc);

  const existing = doc.querySelector(".coreader-snip-overlay");
  existing?.remove();

  const overlay = doc.createElement("div");
  overlay.className = "coreader-snip-overlay";

  const hint = doc.createElement("div");
  hint.className = "coreader-snip-hint";
  hint.textContent = "拖拽框选 PDF 区域发送到 Co-Reader（按 Esc 取消）";
  overlay.appendChild(hint);

  const box = doc.createElement("div");
  box.className = "coreader-snip-box";
  box.style.display = "none";
  overlay.appendChild(box);

  let startX = 0;
  let startY = 0;
  let dragging = false;

  const outerDoc = reader?._iframeWindow?.document as Document | undefined;
  const cleanup = () => {
    overlay.remove();
    doc.removeEventListener("keydown", onKeyDown, true);
    if (outerDoc && outerDoc !== doc) {
      outerDoc.removeEventListener("keydown", onKeyDown, true);
    }
  };

  const onKeyDown = (ev: KeyboardEvent) => {
    if (ev.key === "Escape") {
      ev.preventDefault();
      ev.stopPropagation();
      cleanup();
    }
  };

  overlay.addEventListener("mousedown", (rawEv: Event) => {
    const ev = rawEv as MouseEvent;
    ev.preventDefault();
    dragging = true;
    startX = ev.clientX;
    startY = ev.clientY;
    box.style.display = "block";
    box.style.left = `${startX}px`;
    box.style.top = `${startY}px`;
    box.style.width = "0px";
    box.style.height = "0px";
  });

  overlay.addEventListener("mousemove", (rawEv: Event) => {
    if (!dragging) return;
    const ev = rawEv as MouseEvent;
    const left = Math.min(startX, ev.clientX);
    const top = Math.min(startY, ev.clientY);
    const width = Math.abs(ev.clientX - startX);
    const height = Math.abs(ev.clientY - startY);
    box.style.left = `${left}px`;
    box.style.top = `${top}px`;
    box.style.width = `${width}px`;
    box.style.height = `${height}px`;
  });

  overlay.addEventListener("mouseup", async (rawEv: Event) => {
    if (!dragging) return;
    const ev = rawEv as MouseEvent;
    dragging = false;
    const left = Math.min(startX, ev.clientX);
    const top = Math.min(startY, ev.clientY);
    const width = Math.abs(ev.clientX - startX);
    const height = Math.abs(ev.clientY - startY);
    cleanup();

    if (width < 12 || height < 12) return;

    // Locate which PDF page contains the center of the selection box
    const centerX = left + width / 2;
    const centerY = top + height / 2;
    const pages = doc.querySelectorAll<HTMLElement>(".page[data-page-number]");
    let matchedPage: HTMLElement | null = null;
    pages.forEach((p) => {
      const r = p.getBoundingClientRect();
      if (
        centerX >= r.left &&
        centerX <= r.right &&
        centerY >= r.top &&
        centerY <= r.bottom
      ) {
        matchedPage = p;
      }
    });

    if (!matchedPage) return;
    const pageEl = matchedPage as HTMLElement;
    const pageRect = pageEl.getBoundingClientRect();
    const pageNumber = Number(pageEl.getAttribute("data-page-number") || 1);

    const normRect = {
      x: Math.max(0, Math.min(1, (left - pageRect.left) / Math.max(1, pageRect.width))),
      y: Math.max(0, Math.min(1, (top - pageRect.top) / Math.max(1, pageRect.height))),
      width: Math.max(0.02, Math.min(1, width / Math.max(1, pageRect.width))),
      height: Math.max(0.02, Math.min(1, height / Math.max(1, pageRect.height))),
    };

    try {
      const captured = await capturePdfRegionAsDataUrl({
        reader,
        pageNumber,
        rect: normRect,
      });
      onCaptured({
        id: createId("img"),
        dataUrl: captured.dataUrl,
        mimeType: captured.mimeType,
        pageNumber,
        rect: captured.rect,
        label: `第 ${pageNumber} 页框选截图`,
      });
    } catch (err) {
      Zotero.logError(err as Error);
    }
  });

  doc.addEventListener("keydown", onKeyDown, true);
  if (outerDoc && outerDoc !== doc) {
    outerDoc.addEventListener("keydown", onKeyDown, true);
  }
  doc.body?.appendChild(overlay);
  doc.defaultView?.focus();
}

/**
 * Registers non-intrusive Zotero Reader UI integrations:
 * 1. Text selection popup button: "引用到 Co-Reader"
 * 2. Reader toolbar buttons: Snip region, Capture full page, Place Pin
 */
export function registerReaderIntegrations(
  pluginID: string,
  callbacks: ReaderHookCallbacks,
): void {
  const readerAPI = Zotero.Reader as any;
  if (typeof readerAPI?.registerEventListener !== "function") {
    return;
  }

  // 1. Add "引用到 Co-Reader" to the native text selection popup without replacing native highlight tools
  readerAPI.registerEventListener(
    "renderTextSelectionPopup",
    (event: any) => {
      const { reader, doc, params, append } = event;
      const text = String(params?.annotation?.text ?? "").trim();
      if (!text) return;

      const attachmentKey = getAttachmentKeyFromReader(reader);
      if (!attachmentKey) return;

      const row = doc.createElement("div");
      row.className = "coreader-selection-row";
      row.style.cssText =
        "display: flex; align-items: center; width: 100%; margin-top: 6px; padding-top: 4px;";

      const btn = doc.createElement("button");
      btn.type = "button";
      btn.className = "coreader-selection-btn";
      btn.title = "引用选文到 Co-Reader AI 侧栏";
      btn.textContent = "💬 引用到 AI";
      btn.style.cssText =
        "display: inline-flex; align-items: center; justify-content: center; gap: 4px; " +
        "width: auto; min-width: max-content; height: 28px; padding: 0 12px; " +
        "white-space: nowrap; word-break: keep-all; writing-mode: horizontal-tb; " +
        "border-radius: 6px; font-size: 12px; font-weight: 500; line-height: 1; " +
        "cursor: pointer; background: #2563eb; color: #ffffff; border: none; " +
        "box-sizing: border-box; flex-shrink: 0;";

      btn.addEventListener("click", (ev: MouseEvent) => {
        ev.preventDefault();
        ev.stopPropagation();

        const pos = params?.annotation?.position;
        const pageNumber =
          typeof pos?.pageIndex === "number"
            ? pos.pageIndex + 1
            : getCurrentPageNumber(reader);

        const quote: QuoteRef = {
          id: createId("quote"),
          text,
          pageNumber,
        };
        callbacks.onQuoteToSidebar(attachmentKey, quote);
      });

      row.appendChild(btn);
      append(row);
    },
    pluginID,
  );

  const buildToolbarWrap = (reader: any, doc: Document, attachmentKey: string) => {
    const wrap = doc.createElement("div");
    wrap.className = "coreader-toolbar-group";
    wrap.setAttribute("data-coreader-toolbar", "1");
    wrap.style.cssText =
      "display: inline-flex; align-items: center; gap: 4px; margin-left: 6px; flex-shrink: 0;";

    const mkBtn = (label: string, title: string, onClick: () => void) => {
      const b = doc.createElement("button");
      b.type = "button";
      b.className = "coreader-toolbar-btn";
      b.title = title;
      b.textContent = label;
      b.style.cssText =
        "display: inline-flex; align-items: center; justify-content: center; gap: 2px; " +
        "width: auto; min-width: max-content; height: 26px; padding: 0 8px; " +
        "white-space: nowrap; word-break: keep-all; writing-mode: horizontal-tb; " +
        "font-size: 12px; line-height: 1; border-radius: 5px; cursor: pointer; " +
        "background: transparent; color: inherit; border: 1px solid rgba(128,128,128,0.35); " +
        "box-sizing: border-box; flex-shrink: 0;";
      b.addEventListener("click", (ev: MouseEvent) => {
        ev.preventDefault();
        ev.stopPropagation();
        onClick();
      });
      return b;
    };

    wrap.appendChild(
      mkBtn("✂️ 框选", "框选 PDF 区域截图发送到 Co-Reader", () => {
        startInteractiveSnip(reader, (img) => {
          callbacks.onImageToSidebar(attachmentKey, img);
          showReaderToast(reader, `已框选第 ${img.pageNumber ?? ""} 页区域并添加到 Co-Reader`);
        });
      }),
    );

    wrap.appendChild(
      mkBtn("🖼️ 整页", "截取当前整页发送到 Co-Reader", async () => {
        try {
          const img = await captureCurrentPageAttachment(reader);
          callbacks.onImageToSidebar(attachmentKey, img);
          showReaderToast(reader, `已截取第 ${img.pageNumber ?? ""} 页并添加到 Co-Reader`);
        } catch (err) {
          Zotero.logError(err as Error);
          showReaderToast(
            reader,
            `整页截图失败：${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }),
    );

    wrap.appendChild(
      mkBtn("📌 钉住", "在 PDF 页面上手动放置大头针并关联最新对话", () => {
        callbacks.onRequestManualPin(attachmentKey, reader);
      }),
    );

    return wrap;
  };

  // 2. Add compact action buttons to the PDF reader toolbar
  readerAPI.registerEventListener(
    "renderToolbar",
    (event: any) => {
      const { reader, doc, append } = event;
      const attachmentKey = getAttachmentKeyFromReader(reader);
      if (!attachmentKey) return;
      if (doc.querySelector('[data-coreader-toolbar="1"]')) return;
      append(buildToolbarWrap(reader, doc, attachmentKey));
    },
    pluginID,
  );

  // 3. Retroactively attach toolbar buttons to reader tabs already open before plugin startup
  try {
    const existingReaders = readerAPI._readers ?? [];
    for (const reader of existingReaders) {
      const doc = reader?._iframeWindow?.document as Document | undefined;
      if (!doc || doc.querySelector('[data-coreader-toolbar="1"]')) continue;
      const attachmentKey = getAttachmentKeyFromReader(reader);
      if (!attachmentKey) continue;
      const host =
        doc.querySelector(".toolbar-end") ??
        doc.querySelector(".toolbar .end") ??
        doc.querySelector("#toolbarViewerRight") ??
        doc.querySelector(".toolbar");
      if (host) {
        host.appendChild(buildToolbarWrap(reader, doc, attachmentKey));
      }
    }
  } catch {
    // ignore
  }
}
