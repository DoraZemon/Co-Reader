import type { PinAnchor } from "../types";
import { escapeCssAttrValue, getMainWindow } from "../utils/runtime";
import { getReaderDocument } from "./pdfBridge";

const STYLE_ID = "coreader-pin-overlay-style";
const PIN_LAYER_CLASS = "coreader-pin-layer";
const PIN_ITEM_CLASS = "coreader-pin-marker";

const PIN_OVERLAY_CSS = `
.${PIN_LAYER_CLASS} {
  position: absolute;
  inset: 0;
  pointer-events: none;
  z-index: 45;
}
.${PIN_ITEM_CLASS} {
  position: absolute;
  transform: translate(-50%, -100%);
  pointer-events: auto;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  gap: 3px;
  padding: 2px 6px;
  border-radius: 999px;
  background: rgba(37, 99, 235, 0.92);
  color: #ffffff;
  font-size: 11px;
  font-weight: 600;
  line-height: 1.2;
  box-shadow: 0 2px 8px rgba(15, 23, 42, 0.28);
  border: 1.5px solid #ffffff;
  user-select: none;
  transition: transform 0.14s ease, background-color 0.14s ease;
}
.${PIN_ITEM_CLASS}:hover {
  transform: translate(-50%, -110%) scale(1.08);
  background: rgba(29, 78, 216, 1);
  z-index: 60;
}
.${PIN_ITEM_CLASS}.is-highlighted {
  background: #f59e0b;
  transform: translate(-50%, -112%) scale(1.16);
}
.coreader-pin-placing .page {
  cursor: crosshair !important;
}
.coreader-snip-overlay {
  position: fixed;
  inset: 0;
  z-index: 9999;
  cursor: crosshair;
  background: rgba(15, 23, 42, 0.16);
}
.coreader-snip-box {
  position: fixed;
  border: 2px solid #2563eb;
  background: rgba(37, 99, 235, 0.14);
  pointer-events: none;
}
.coreader-snip-hint {
  position: fixed;
  top: 14px;
  left: 50%;
  transform: translateX(-50%);
  background: rgba(15, 23, 42, 0.88);
  color: #fff;
  padding: 6px 14px;
  border-radius: 999px;
  font-size: 12px;
  pointer-events: none;
}
`;

export interface PinOverlayCallbacks {
  onPinDoubleClick: (pin: PinAnchor, key: string) => void;
  onPinRemove?: (pin: PinAnchor, key: string) => void;
}

export function ensureReaderOverlayStyle(doc: Document): void {
  if (doc.getElementById(STYLE_ID)) return;
  const style = doc.createElement("style");
  style.id = STYLE_ID;
  style.textContent = PIN_OVERLAY_CSS;
  (doc.head ?? doc.documentElement)?.appendChild(style);
}

/**
 * Renders and synchronizes 📌 pin markers directly onto Zotero's PDF.js page elements.
 */
export class PdfPinOverlayManager {
  private observerByReader = new WeakMap<object, MutationObserver>();
  private pinsByAttachment = new Map<string, PinAnchor[]>();
  private callbacks: PinOverlayCallbacks;
  private placingCleanup: (() => void) | null = null;

  constructor(callbacks: PinOverlayCallbacks) {
    this.callbacks = callbacks;
  }

  private ensureStyle(doc: Document): void {
    ensureReaderOverlayStyle(doc);
  }

  public setPins(attachmentKey: string, pins: PinAnchor[], reader?: any): void {
    this.pinsByAttachment.set(attachmentKey, pins);
    if (reader) {
      this.renderForReader(reader, attachmentKey);
    }
  }

  public attachObserver(reader: any, attachmentKey: string): void {
    if (!reader || this.observerByReader.has(reader)) return;
    const doc = getReaderDocument(reader);
    const viewer = doc?.getElementById("viewer");
    if (!doc || !viewer) return;

    this.ensureStyle(doc);

    const mainWin = getMainWindow();
    const ObserverCtor =
      mainWin?.MutationObserver ??
      (typeof MutationObserver !== "undefined" ? MutationObserver : null);
    if (!ObserverCtor) {
      this.renderForReader(reader, attachmentKey);
      return;
    }

    try {
      let rafPending = false;
      const observer: MutationObserver = new ObserverCtor(() => {
        if (rafPending) return;
        rafPending = true;
        doc.defaultView?.requestAnimationFrame(() => {
          rafPending = false;
          this.renderForReader(reader, attachmentKey);
        });
      });

      observer.observe(viewer, { childList: true, subtree: false });
      this.observerByReader.set(reader, observer);
    } catch (err) {
      Zotero.logError(err as Error);
    }
    this.renderForReader(reader, attachmentKey);
  }

  public renderForReader(reader: any, attachmentKey: string): void {
    const doc = getReaderDocument(reader);
    if (!doc) return;
    this.ensureStyle(doc);

    const pins = this.pinsByAttachment.get(attachmentKey) ?? [];
    const byPage = new Map<number, PinAnchor[]>();
    for (const pin of pins) {
      const list = byPage.get(pin.pageNumber) ?? [];
      list.push(pin);
      byPage.set(pin.pageNumber, list);
    }

    const pageNodes = doc.querySelectorAll(".page[data-page-number]");
    pageNodes.forEach((rawNode) => {
      const pageEl = rawNode as HTMLElement;
      const pageNum = Number(pageEl.getAttribute("data-page-number") || 0);
      let layer = pageEl.querySelector(`:scope > .${PIN_LAYER_CLASS}`) as HTMLElement | null;
      const pagePins = byPage.get(pageNum) ?? [];

      if (!pagePins.length) {
        layer?.remove();
        return;
      }

      if (!layer) {
        layer = doc.createElement("div");
        layer.className = PIN_LAYER_CLASS;
        pageEl.appendChild(layer);
      }

      layer.replaceChildren();
      for (const pin of pagePins) {
        const badge = doc.createElement("button");
        badge.type = "button";
        badge.className = PIN_ITEM_CLASS;
        badge.dataset.pinId = pin.id;
        badge.style.left = `${(pin.x * 100).toFixed(2)}%`;
        badge.style.top = `${(pin.y * 100).toFixed(2)}%`;
        badge.title = `${pin.label}\n双击跳转到右侧栏对话（右键移除）`;
        badge.textContent = `📌 ${pin.label.slice(0, 12)}`;

        badge.addEventListener("dblclick", (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          this.callbacks.onPinDoubleClick(pin, attachmentKey);
        });

        badge.addEventListener("contextmenu", (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          this.callbacks.onPinRemove?.(pin, attachmentKey);
        });

        layer.appendChild(badge);
      }
    });
  }

  public highlightPin(reader: any, pinId: string): void {
    const doc = getReaderDocument(reader);
    if (!doc) return;
    const el = doc.querySelector<HTMLElement>(
      `.${PIN_ITEM_CLASS}[data-pin-id="${escapeCssAttrValue(pinId)}"]`,
    );
    if (!el) return;
    el.classList.add("is-highlighted");
    doc.defaultView?.setTimeout(() => {
      el.classList.remove("is-highlighted");
    }, 1800);
  }

  /**
   * Lets the user click anywhere on a PDF page to place a pin manually.
   */
  public startManualPinPlacement(
    reader: any,
    onPicked: (loc: { pageNumber: number; x: number; y: number }) => void,
    onCancel?: () => void,
  ): void {
    this.cancelManualPinPlacement();
    const doc = getReaderDocument(reader);
    if (!doc || !doc.body) return;
    this.ensureStyle(doc);

    doc.body.classList.add("coreader-pin-placing");
    const hint = doc.createElement("div");
    hint.className = "coreader-snip-hint";
    hint.textContent = "请在 PDF 页面上点击放置 📌 大头针（按 Esc 取消）";
    doc.body.appendChild(hint);

    const onClick = (ev: MouseEvent) => {
      const target = ev.target as HTMLElement | null;
      const pageEl = target?.closest(".page[data-page-number]") as HTMLElement | null;
      if (!pageEl) return;

      ev.preventDefault();
      ev.stopPropagation();

      const rect = pageEl.getBoundingClientRect();
      const pageNumber = Number(pageEl.getAttribute("data-page-number") || 1);
      const x = Math.max(0.03, Math.min(0.97, (ev.clientX - rect.left) / Math.max(1, rect.width)));
      const y = Math.max(0.03, Math.min(0.97, (ev.clientY - rect.top) / Math.max(1, rect.height)));

      cleanup();
      onPicked({ pageNumber, x, y });
    };

    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") {
        cleanup();
        onCancel?.();
      }
    };

    const cleanup = () => {
      hint.remove();
      doc.body?.classList.remove("coreader-pin-placing");
      doc.removeEventListener("click", onClick, true);
      doc.removeEventListener("keydown", onKeyDown, true);
      this.placingCleanup = null;
    };

    this.placingCleanup = cleanup;
    doc.addEventListener("click", onClick, true);
    doc.addEventListener("keydown", onKeyDown, true);
  }

  public cancelManualPinPlacement(): void {
    this.placingCleanup?.();
    this.placingCleanup = null;
  }

  public destroy(): void {
    this.cancelManualPinPlacement();
    this.pinsByAttachment.clear();
  }
}
