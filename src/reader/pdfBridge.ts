import type {
  ImageAttachment,
  PdfToolRuntime,
  ToolExecutionResult,
} from "../types";
import { createId } from "../services/storage";
import { getMainWindow } from "../utils/runtime";
import {
  type PageRegion,
  type PdfTextItemLike,
  extractPageText,
  searchPagesText,
} from "./pdfExtractor";

export interface NormalizedRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

const ZOTERO_KEY_RE = /^[23456789ABCDEFGHIJKLMNPQRSTUVWXYZ]{8}$/;

export function isValidZoteroKey(key: unknown): key is string {
  return typeof key === "string" && ZOTERO_KEY_RE.test(key);
}

function unwrapPdfObject<T>(obj: T): T {
  if (!obj || typeof obj !== "object") return obj;
  try {
    const cu = (globalThis as any).Components?.utils;
    if (typeof cu?.waiveXrays === "function") {
      return cu.waiveXrays(obj);
    }
  } catch {
    // ignore
  }
  return (obj as any).wrappedJSObject ?? obj;
}

function cloneToWindow<T>(obj: T, targetWin: Window | null | undefined): T {
  if (!obj || !targetWin) return obj;
  try {
    const cu = (globalThis as any).Components?.utils;
    if (typeof cu?.cloneInto === "function") {
      return cu.cloneInto(obj, targetWin, { wrapReflectors: true });
    }
  } catch {
    // ignore
  }
  return obj;
}

/**
 * Resolves the inner PDF.js iframe window inside a Zotero 8/10 reader tab.
 * In Zotero 10, reader._iframeWindow is the outer React chrome, while
 * PDFViewerApplication and .page[data-page-number] live in
 * reader._internalReader._primaryView._iframeWindow.
 */
export function getPdfViewerWindow(reader: any): Window | null {
  try {
    const candidates = [
      reader?._internalReader?._primaryView?._iframeWindow,
      reader?._primaryView?._iframeWindow,
      reader?._internalReader?._iframeWindow,
      reader?._iframeWindow,
      reader?._window,
    ];
    for (const win of candidates) {
      if (win && (win.PDFViewerApplication || win.wrappedJSObject?.PDFViewerApplication)) {
        return win;
      }
    }
    for (const win of candidates) {
      if (win?.document?.querySelector?.(".page[data-page-number]")) {
        return win;
      }
    }
    return candidates.find((w) => Boolean(w?.document)) ?? null;
  } catch {
    return null;
  }
}

/**
 * Safely locates the underlying PDF.js PDFViewerApplication inside a Zotero reader tab.
 */
export function getPdfViewerApp(reader: any): any | null {
  try {
    const iframeWin = getPdfViewerWindow(reader) as any;
    if (!iframeWin) return null;
    return (
      iframeWin.PDFViewerApplication ??
      iframeWin.wrappedJSObject?.PDFViewerApplication ??
      null
    );
  } catch {
    return null;
  }
}

export function getReaderDocument(reader: any): Document | null {
  try {
    return getPdfViewerWindow(reader)?.document ?? null;
  } catch {
    return null;
  }
}

export function showReaderToast(reader: any, message: string, durationMs = 2400): void {
  try {
    const doc = getReaderDocument(reader) ?? reader?._iframeWindow?.document;
    if (!doc?.body) return;
    const existing = doc.querySelector(".coreader-toast-banner");
    existing?.remove();
    const toast = doc.createElement("div");
    toast.className = "coreader-toast-banner";
    toast.textContent = message;
    toast.style.cssText =
      "position: fixed; top: 16px; left: 50%; transform: translateX(-50%); z-index: 10000; " +
      "background: rgba(15, 23, 42, 0.9); color: #ffffff; padding: 6px 14px; border-radius: 999px; " +
      "font-size: 12px; pointer-events: none; box-shadow: 0 4px 12px rgba(0,0,0,0.22);";
    doc.body.appendChild(toast);
    doc.defaultView?.setTimeout(() => {
      toast.remove();
    }, durationMs);
  } catch {
    // ignore
  }
}

export function safeGetZoteroItem(itemID: unknown): Zotero.Item | null {
  if (typeof itemID !== "number" || !Number.isInteger(itemID) || itemID <= 0) {
    return null;
  }
  try {
    const item = Zotero.Items.get(itemID);
    return item ? item : null;
  } catch {
    return null;
  }
}

export function safeGetZoteroItemByKey(key: string): Zotero.Item | null {
  if (!isValidZoteroKey(key)) {
    return null;
  }
  try {
    const item = Zotero.Items.getByLibraryAndKey(
      Zotero.Libraries.userLibraryID,
      key,
    );
    return item ? item : null;
  } catch {
    return null;
  }
}

export function getSelectedTabReader(): any | null {
  try {
    const win = getMainWindow();
    const selectedID = win?.Zotero_Tabs?.selectedID;
    if (selectedID && typeof (Zotero.Reader as any)?.getByTabID === "function") {
      const reader = (Zotero.Reader as any).getByTabID(selectedID);
      if (reader) return reader;
    }
  } catch {
    // ignore
  }
  return null;
}

export function getActiveReaderByAttachmentKey(
  attachmentKey: string,
  sourceItem?: Zotero.Item | null,
): any | null {
  try {
    const readers = (Zotero.Reader as any)?._readers ?? [];

    // 1. Exact match by attachmentKey or raw reader.itemID
    for (const reader of readers) {
      if (!reader) continue;
      if (String(reader.itemID ?? "") === attachmentKey) {
        return reader;
      }
      const item = safeGetZoteroItem(reader.itemID);
      if (item && item.key === attachmentKey) {
        return reader;
      }
    }

    // 2. Sibling/parent match (e.g., paper has original PDF + translated PDF)
    const refItem = sourceItem ?? safeGetZoteroItemByKey(attachmentKey);
    const targetParentID = refItem
      ? (refItem.parentItemID || refItem.id)
      : null;

    const selectedReader = getSelectedTabReader();
    if (selectedReader && targetParentID) {
      const sItem = safeGetZoteroItem(selectedReader.itemID);
      if (sItem && (sItem.id === targetParentID || sItem.parentItemID === targetParentID)) {
        return selectedReader;
      }
    }

    if (targetParentID) {
      for (const reader of readers) {
        if (!reader) continue;
        const item = safeGetZoteroItem(reader.itemID);
        if (item && (item.id === targetParentID || item.parentItemID === targetParentID)) {
          return reader;
        }
      }
    }

    // 3. Fallback: if the currently focused tab is a PDF reader (including virtual/translated views)
    if (selectedReader) {
      return selectedReader;
    }
  } catch {
    // ignore
  }
  return null;
}

export function getCurrentPageNumber(reader: any): number {
  const app = getPdfViewerApp(reader);
  const page = Number(app?.page ?? app?.pdfViewer?.currentPageNumber ?? 1);
  return Number.isFinite(page) && page >= 1 ? page : 1;
}

export function getTotalPages(reader: any): number {
  const app = getPdfViewerApp(reader);
  return Number(app?.pagesCount ?? app?.pdfDocument?.numPages ?? 0);
}

export function navigateReaderToPage(
  reader: any,
  pageNumber: number,
  yRatio?: number,
): boolean {
  try {
    const app = getPdfViewerApp(reader);
    const total = getTotalPages(reader);
    const clampedPage = Math.max(1, total ? Math.min(total, pageNumber) : pageNumber);

    if (typeof reader?.navigate === "function") {
      reader.navigate({
        pageIndex: clampedPage - 1,
      });
    } else if (app?.pdfViewer) {
      app.pdfViewer.currentPageNumber = clampedPage;
    }

    if (typeof yRatio === "number" && app?.pdfViewer) {
      const doc = getReaderDocument(reader);
      const container = doc?.getElementById("viewerContainer");
      const pageEl = doc?.querySelector(
        `.page[data-page-number="${clampedPage}"]`,
      ) as HTMLElement | null;
      if (container && pageEl) {
        const targetTop =
          pageEl.offsetTop + pageEl.clientHeight * Math.max(0, Math.min(1, yRatio)) - 120;
        container.scrollTo({ top: Math.max(0, targetTop), behavior: "smooth" });
      }
    }
    return true;
  } catch (err) {
    Zotero.logError(err as Error);
    return false;
  }
}

export function buildDocumentMetadataText(attachmentItem: Zotero.Item, reader: any): string {
  const parentItem = safeGetZoteroItem(attachmentItem.parentItemID);
  const title =
    parentItem?.getField("title") ||
    attachmentItem.getField("title") ||
    attachmentItem.attachmentFilename ||
    "Untitled PDF";
  const creators = parentItem
    ? parentItem
        .getCreators()
        .map((c) => [c.firstName, c.lastName].filter(Boolean).join(" "))
        .filter(Boolean)
        .slice(0, 6)
        .join(", ")
    : "";
  const year = parentItem?.getField("date") || "";
  const totalPages = getTotalPages(reader);
  const currentPage = getCurrentPageNumber(reader);

  const lines = [`标题: ${title}`];
  if (creators) lines.push(`作者: ${creators}`);
  if (year) lines.push(`日期: ${year}`);
  if (totalPages > 0) lines.push(`总页数: ${totalPages}（用户当前阅读第 ${currentPage} 页）`);
  return lines.join("\n");
}

function regionToNormalizedRect(
  region: PageRegion = "full",
  customRect?: NormalizedRect,
): NormalizedRect {
  if (
    customRect &&
    Number.isFinite(customRect.x) &&
    Number.isFinite(customRect.y) &&
    Number.isFinite(customRect.width) &&
    Number.isFinite(customRect.height) &&
    customRect.width > 0.01 &&
    customRect.height > 0.01
  ) {
    const x = Math.max(0, Math.min(0.99, customRect.x));
    const y = Math.max(0, Math.min(0.99, customRect.y));
    const width = Math.max(0.01, Math.min(1 - x, customRect.width));
    const height = Math.max(0.01, Math.min(1 - y, customRect.height));
    return { x, y, width, height };
  }

  switch (region) {
    case "top":
      return { x: 0, y: 0, width: 1, height: 0.55 };
    case "bottom":
      return { x: 0, y: 0.45, width: 1, height: 0.55 };
    case "left":
      return { x: 0, y: 0, width: 0.54, height: 1 };
    case "right":
      return { x: 0.46, y: 0, width: 0.54, height: 1 };
    case "full":
    default:
      return { x: 0, y: 0, width: 1, height: 1 };
  }
}

/**
 * Renders a PDF page (or normalized sub-rectangle) onto an offscreen canvas
 * and returns a compressed JPEG/PNG data URL suitable for multimodal LLMs.
 */
export async function capturePdfRegionAsDataUrl(params: {
  reader: any;
  pageNumber: number;
  region?: PageRegion;
  rect?: NormalizedRect;
  scale?: number;
}): Promise<{ dataUrl: string; mimeType: string; rect: NormalizedRect }> {
  const { reader, pageNumber, region = "full", rect, scale = 1.6 } = params;
  const app = getPdfViewerApp(reader);
  const doc = getReaderDocument(reader);
  if (!app?.pdfDocument || !doc) {
    throw new Error("PDF 文档尚未加载完成");
  }

  const numPages = Number(app.pdfDocument.numPages || 0);
  if (pageNumber < 1 || pageNumber > numPages) {
    throw new Error(`页码超出范围: ${pageNumber}（共 ${numPages} 页）`);
  }

  const iframeWin = doc.defaultView;
  let sourceCanvas: HTMLCanvasElement | null = null;

  // Fast path: reuse already-rendered high-DPI PDF.js page canvas when available
  const existingCanvas = app.pdfViewer?._pages?.[pageNumber - 1]?.canvas as
    | HTMLCanvasElement
    | undefined;
  if (existingCanvas && existingCanvas.width > 0 && existingCanvas.height > 0) {
    sourceCanvas = existingCanvas;
  } else {
    const rawPdfPage = await app.pdfDocument.getPage(pageNumber);
    const pdfPage = unwrapPdfObject(rawPdfPage);
    const viewport = unwrapPdfObject(
      pdfPage.getViewport(cloneToWindow({ scale }, iframeWin)),
    );

    const vw = Number(viewport?.width || 0);
    const vh = Number(viewport?.height || 0);
    if (!Number.isFinite(vw) || !Number.isFinite(vh) || vw <= 0 || vh <= 0) {
      throw new Error(`无法获取第 ${pageNumber} 页有效视口尺寸`);
    }

    const fullCanvas = doc.createElement("canvas") as HTMLCanvasElement;
    fullCanvas.width = Math.max(1, Math.floor(vw));
    fullCanvas.height = Math.max(1, Math.floor(vh));
    const ctx = fullCanvas.getContext("2d") as CanvasRenderingContext2D | null;
    if (!ctx) {
      throw new Error("无法创建 Canvas 2D 上下文");
    }

    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, fullCanvas.width, fullCanvas.height);

    const renderParams = cloneToWindow(
      { canvasContext: ctx, viewport },
      iframeWin,
    );
    const renderTask = unwrapPdfObject(pdfPage.render(renderParams));
    await renderTask.promise;
    sourceCanvas = fullCanvas;
  }

  const norm = regionToNormalizedRect(region, rect);
  const sx = Math.floor(norm.x * sourceCanvas.width);
  const sy = Math.floor(norm.y * sourceCanvas.height);
  const sw = Math.max(1, Math.floor(norm.width * sourceCanvas.width));
  const sh = Math.max(1, Math.floor(norm.height * sourceCanvas.height));

  // Cap maximum dimension to keep vision payload fast & affordable
  const maxDim = 1400;
  const downscale = Math.min(1, maxDim / Math.max(sw, sh));
  const outCanvas = doc.createElement("canvas") as HTMLCanvasElement;
  outCanvas.width = Math.max(1, Math.floor(sw * downscale));
  outCanvas.height = Math.max(1, Math.floor(sh * downscale));
  const outCtx = outCanvas.getContext("2d") as CanvasRenderingContext2D | null;
  if (!outCtx) {
    throw new Error("无法创建输出 Canvas 上下文");
  }
  outCtx.fillStyle = "#ffffff";
  outCtx.fillRect(0, 0, outCanvas.width, outCanvas.height);
  outCtx.drawImage(
    sourceCanvas,
    sx,
    sy,
    sw,
    sh,
    0,
    0,
    outCanvas.width,
    outCanvas.height,
  );

  const mimeType = "image/jpeg";
  const dataUrl = outCanvas.toDataURL(mimeType, 0.86);
  return { dataUrl, mimeType, rect: norm };
}

export async function captureCurrentPageAttachment(
  reader: any,
): Promise<ImageAttachment> {
  const pageNumber = getCurrentPageNumber(reader);
  const { dataUrl, mimeType, rect } = await capturePdfRegionAsDataUrl({
    reader,
    pageNumber,
    region: "full",
  });
  return {
    id: createId("img"),
    dataUrl,
    mimeType,
    pageNumber,
    rect,
    label: `第 ${pageNumber} 页整页截图`,
  };
}

/**
 * Creates the PdfToolRuntime bound to a live Zotero PDF reader instance.
 */
export function createPdfToolRuntime(params: {
  reader: any;
  allowPdfRead: boolean;
  allowPdfScreenshot: boolean;
}): PdfToolRuntime {
  const { reader, allowPdfRead, allowPdfScreenshot } = params;
  const pageTextCache = new Map<number, string>();

  async function getPageFullText(pageNum: number): Promise<string> {
    const cached = pageTextCache.get(pageNum);
    if (cached !== undefined) return cached;

    const app = getPdfViewerApp(reader);
    if (!app?.pdfDocument) {
      throw new Error("PDF 文档尚未加载完成");
    }
    const iframeWin = getPdfViewerWindow(reader);
    const pdfPage = unwrapPdfObject(await app.pdfDocument.getPage(pageNum));
    const viewport = unwrapPdfObject(
      pdfPage.getViewport(cloneToWindow({ scale: 1 }, iframeWin)),
    );
    const textContent = unwrapPdfObject(await pdfPage.getTextContent());
    const res = extractPageText({
      items: (textContent?.items ?? []) as PdfTextItemLike[],
      pageWidth: viewport.width,
      pageHeight: viewport.height,
      region: "full",
      offset: 0,
      maxChars: 200000,
    });
    pageTextCache.set(pageNum, res.text);
    return res.text;
  }

  return {
    allowPdfRead,
    allowPdfScreenshot,

    async searchPdf(query: string, maxResults = 8): Promise<ToolExecutionResult> {
      const app = getPdfViewerApp(reader);
      if (!app?.pdfDocument) {
        return { text: "当前 PDF 文档尚未加载，无法搜索。" };
      }
      const total = Number(app.pdfDocument.numPages || 0);
      const pages: Array<{ pageNumber: number; text: string }> = [];
      for (let p = 1; p <= total; p++) {
        const text = await getPageFullText(p);
        pages.push({ pageNumber: p, text });
      }
      const hits = searchPagesText(pages, query, maxResults);
      if (!hits.length) {
        return {
          text: `全文共 ${total} 页，未找到与 "${query}" 匹配的内容。`,
        };
      }
      const formatted = hits
        .map(
          (h) =>
            `- [P.${h.pageNumber}] (匹配 ${h.matchCount} 处): ${h.snippet}`,
        )
        .join("\n");
      return {
        text: `在全文（共 ${total} 页）中找到 ${hits.length} 页匹配 "${query}"：\n${formatted}`,
        pageNumber: hits[0].pageNumber,
      };
    },

    async readPdfPage({
      page,
      region = "full",
      offset = 0,
      maxChars = 4500,
    }): Promise<ToolExecutionResult> {
      const app = getPdfViewerApp(reader);
      if (!app?.pdfDocument) {
        return { text: "当前 PDF 文档尚未加载，无法读取页面。" };
      }
      const total = Number(app.pdfDocument.numPages || 0);
      if (page < 1 || page > total) {
        return { text: `页码无效：请求第 ${page} 页，但文档共 ${total} 页。` };
      }

      const iframeWin = getPdfViewerWindow(reader);
      const pdfPage = unwrapPdfObject(await app.pdfDocument.getPage(page));
      const viewport = unwrapPdfObject(
        pdfPage.getViewport(cloneToWindow({ scale: 1 }, iframeWin)),
      );
      const textContent = unwrapPdfObject(await pdfPage.getTextContent());
      const extracted = extractPageText({
        items: (textContent?.items ?? []) as PdfTextItemLike[],
        pageWidth: viewport.width,
        pageHeight: viewport.height,
        region,
        offset,
        maxChars,
      });

      const header = `[P.${page}/${total} | region=${region} | layout=${extracted.columnLayout} | chars=${extracted.offset}-${extracted.offset + extracted.text.length}/${extracted.totalChars}]`;
      const footer =
        extracted.nextOffset !== null
          ? `\n\n(本页内容较长，后续内容可传入 offset=${extracted.nextOffset} 续读)`
          : "";
      return {
        text: `${header}\n${extracted.text || "(该区域未提取到可选文本，可能是扫描页或纯图片，可尝试 render_pdf_region 截图查看)"}${footer}`,
        pageNumber: page,
      };
    },

    async renderPdfRegion({
      page,
      region = "full",
      rect,
    }): Promise<ToolExecutionResult> {
      const { dataUrl, rect: norm } = await capturePdfRegionAsDataUrl({
        reader,
        pageNumber: page,
        region,
        rect,
      });
      return {
        text: `已成功截取第 ${page} 页图像（区域 x=${norm.x.toFixed(2)}, y=${norm.y.toFixed(2)}, w=${norm.width.toFixed(2)}, h=${norm.height.toFixed(2)}）。`,
        imageDataUrl: dataUrl,
        pageNumber: page,
      };
    },
  };
}
