export interface PdfTextItemLike {
  str: string;
  transform: number[]; // [a, b, c, d, tx, ty]
  width?: number;
  height?: number;
  hasEOL?: boolean;
}

export type PageRegion = "full" | "top" | "bottom" | "left" | "right";

export interface ExtractedRegionResult {
  text: string;
  totalChars: number;
  offset: number;
  nextOffset: number | null;
  columnLayout: "single" | "two-column";
}

interface PositionedItem {
  str: string;
  x: number; // normalized [0..1] left -> right
  y: number; // normalized [0..1] top -> bottom
  width: number;
}

function normalizeItems(
  items: PdfTextItemLike[],
  pageWidth: number,
  pageHeight: number,
): PositionedItem[] {
  const w = Math.max(1, pageWidth);
  const h = Math.max(1, pageHeight);
  const out: PositionedItem[] = [];

  for (const item of items) {
    if (!item || typeof item.str !== "string") continue;
    const text = item.str;
    if (!text.trim()) continue;
    const tx = Number(item.transform?.[4] ?? 0);
    const ty = Number(item.transform?.[5] ?? 0);
    const itemW = Number(item.width ?? 0);
    out.push({
      str: text,
      x: Math.max(0, Math.min(1, tx / w)),
      // PDF origin is bottom-left; convert to top-down [0..1]
      y: Math.max(0, Math.min(1, 1 - ty / h)),
      width: Math.max(0, Math.min(1, itemW / w)),
    });
  }
  return out;
}

function filterByRegion(
  items: PositionedItem[],
  region: PageRegion,
): PositionedItem[] {
  switch (region) {
    case "top":
      return items.filter((it) => it.y <= 0.54);
    case "bottom":
      return items.filter((it) => it.y >= 0.46);
    case "left":
      return items.filter((it) => it.x + it.width * 0.5 <= 0.53);
    case "right":
      return items.filter((it) => it.x + it.width * 0.5 >= 0.47);
    case "full":
    default:
      return items;
  }
}

/**
 * Detects whether a page uses a two-column academic layout by checking
 * whether most text items stay clearly left or right of the center gutter.
 */
function detectTwoColumn(items: PositionedItem[]): boolean {
  if (items.length < 16) return false;
  let leftOnly = 0;
  let rightOnly = 0;
  let crossing = 0;

  for (const it of items) {
    // Ignore top/bottom headers & footers
    if (it.y < 0.08 || it.y > 0.92) continue;
    const rightEdge = it.x + it.width;
    if (rightEdge < 0.49) {
      leftOnly++;
    } else if (it.x > 0.51) {
      rightOnly++;
    } else if (it.width > 0.12) {
      crossing++;
    }
  }

  const totalSide = leftOnly + rightOnly;
  return (
    leftOnly >= 6 &&
    rightOnly >= 6 &&
    crossing < totalSide * 0.18
  );
}

function joinLines(items: PositionedItem[]): string {
  if (!items.length) return "";
  const sorted = [...items].sort((a, b) => {
    if (Math.abs(a.y - b.y) > 0.008) return a.y - b.y;
    return a.x - b.x;
  });

  const lines: string[] = [];
  let currentLine: PositionedItem[] = [];
  let currentY = sorted[0].y;

  const flushLine = () => {
    if (!currentLine.length) return;
    currentLine.sort((a, b) => a.x - b.x);
    let lineText = "";
    for (let i = 0; i < currentLine.length; i++) {
      const part = currentLine[i].str;
      if (i > 0) {
        const prev = currentLine[i - 1];
        const gap = currentLine[i].x - (prev.x + prev.width);
        if (gap > 0.004 && !lineText.endsWith(" ") && !part.startsWith(" ")) {
          lineText += " ";
        }
      }
      lineText += part;
    }
    const cleaned = lineText.replace(/\s+/g, " ").trim();
    if (cleaned) {
      lines.push(cleaned);
    }
  };

  for (const it of sorted) {
    if (Math.abs(it.y - currentY) > 0.011) {
      flushLine();
      currentLine = [it];
      currentY = it.y;
    } else {
      currentLine.push(it);
    }
  }
  flushLine();

  return lines.join("\n");
}

/**
 * Extracts readable text from PDF.js text items with academic two-column awareness,
 * region slicing, and offset pagination.
 */
export function extractPageText(params: {
  items: PdfTextItemLike[];
  pageWidth: number;
  pageHeight: number;
  region?: PageRegion;
  offset?: number;
  maxChars?: number;
}): ExtractedRegionResult {
  const {
    items,
    pageWidth,
    pageHeight,
    region = "full",
    offset = 0,
    maxChars = 4500,
  } = params;

  const normalized = normalizeItems(items, pageWidth, pageHeight);
  const filtered = filterByRegion(normalized, region);
  const isTwoCol = region === "full" && detectTwoColumn(filtered);

  let fullText = "";
  if (isTwoCol) {
    const header = filtered.filter((it) => it.y < 0.08);
    const body = filtered.filter((it) => it.y >= 0.08 && it.y <= 0.92);
    const footer = filtered.filter((it) => it.y > 0.92);

    const leftCol = body.filter((it) => it.x + it.width * 0.5 < 0.5);
    const rightCol = body.filter((it) => it.x + it.width * 0.5 >= 0.5);

    const sections = [
      joinLines(header),
      joinLines(leftCol),
      joinLines(rightCol),
      joinLines(footer),
    ].filter(Boolean);
    fullText = sections.join("\n\n");
  } else {
    fullText = joinLines(filtered);
  }

  const safeOffset = Math.max(0, Math.min(offset, fullText.length));
  const slice = fullText.slice(safeOffset, safeOffset + maxChars);
  const nextOffset =
    safeOffset + maxChars < fullText.length ? safeOffset + maxChars : null;

  return {
    text: slice,
    totalChars: fullText.length,
    offset: safeOffset,
    nextOffset,
    columnLayout: isTwoCol ? "two-column" : "single",
  };
}

export interface SearchHit {
  pageNumber: number;
  snippet: string;
  matchCount: number;
}

export function searchPagesText(
  pages: Array<{ pageNumber: number; text: string }>,
  query: string,
  maxResults = 8,
): SearchHit[] {
  const q = query.trim();
  if (!q) return [];
  const lowerQ = q.toLowerCase();
  const limit = Math.max(1, Math.min(20, maxResults));
  const hits: SearchHit[] = [];

  for (const page of pages) {
    const lowerText = page.text.toLowerCase();
    let idx = lowerText.indexOf(lowerQ);
    if (idx === -1) continue;

    let matchCount = 0;
    let searchPos = idx;
    while (searchPos !== -1) {
      matchCount++;
      searchPos = lowerText.indexOf(lowerQ, searchPos + lowerQ.length);
    }

    const start = Math.max(0, idx - 90);
    const end = Math.min(page.text.length, idx + q.length + 140);
    const snippet =
      (start > 0 ? "..." : "") +
      page.text.slice(start, end).replace(/\s+/g, " ") +
      (end < page.text.length ? "..." : "");

    hits.push({
      pageNumber: page.pageNumber,
      snippet,
      matchCount,
    });

    if (hits.length >= limit) break;
  }

  return hits;
}
