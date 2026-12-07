/**
 * Safe accessors for browser/Gecko globals that may not exist directly in
 * Zotero's bootstrap.js loadSubScript sandbox.
 */

export function getMainWindow(): any | null {
  try {
    if (typeof Zotero !== "undefined" && typeof Zotero.getMainWindow === "function") {
      return Zotero.getMainWindow();
    }
  } catch {
    // ignore in non-Zotero test environments
  }
  return typeof globalThis !== "undefined" ? (globalThis as any) : null;
}

export function getPathUtils(): typeof PathUtils | null {
  if (typeof PathUtils !== "undefined") return PathUtils;
  const win = getMainWindow();
  return win?.PathUtils ?? null;
}

export function getIOUtils(): typeof IOUtils | null {
  if (typeof IOUtils !== "undefined") return IOUtils;
  const win = getMainWindow();
  return win?.IOUtils ?? null;
}

export function getFetch(): typeof fetch {
  if (typeof fetch === "function") return fetch;
  const win = getMainWindow();
  if (typeof win?.fetch === "function") {
    return win.fetch.bind(win);
  }
  throw new Error("当前运行环境缺少 fetch 接口");
}

export function createAbortController(): AbortController {
  if (typeof AbortController === "function") {
    return new AbortController();
  }
  const win = getMainWindow();
  if (typeof win?.AbortController === "function") {
    return new win.AbortController();
  }
  throw new Error("当前运行环境缺少 AbortController");
}

export function createTextDecoder(): TextDecoder {
  if (typeof TextDecoder === "function") {
    return new TextDecoder("utf-8");
  }
  const win = getMainWindow();
  if (typeof win?.TextDecoder === "function") {
    return new win.TextDecoder("utf-8");
  }
  throw new Error("当前运行环境缺少 TextDecoder");
}

export function createFileReader(doc?: Document | null): FileReader {
  const win = doc?.defaultView ?? getMainWindow();
  if (typeof win?.FileReader === "function") {
    return new win.FileReader();
  }
  if (typeof FileReader === "function") {
    return new FileReader();
  }
  throw new Error("当前运行环境缺少 FileReader");
}

export function escapeCssAttrValue(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

/**
 * Safely injects HTML5 markup (including void tags like <br>/<hr>/<img>,
 * HTML entities, and KaTeX output) into an element inside an XHTML/XUL document
 * such as Zotero's zotero.xhtml without triggering Gecko's strict XML parser
 * SyntaxError ("An invalid or illegal string was specified").
 */
export function setHtmlContent(
  target: HTMLElement,
  html: string,
  fallbackText?: string,
): void {
  const doc = target.ownerDocument;
  if (!doc) {
    target.textContent = fallbackText ?? html;
    return;
  }
  try {
    const win = doc.defaultView ?? getMainWindow();
    const ParserCtor =
      win?.DOMParser ?? (typeof DOMParser !== "undefined" ? DOMParser : null);
    if (ParserCtor) {
      const parser = new ParserCtor();
      const parsed = parser.parseFromString(html, "text/html") as Document;
      const parsedBody = parsed.body;
      const nodes: Node[] = [];
      if (parsedBody) {
        for (const child of Array.from(parsedBody.childNodes)) {
          if (child) {
            nodes.push(doc.importNode(child, true));
          }
        }
      }
      target.replaceChildren(...nodes);
      return;
    }
    target.innerHTML = html;
  } catch (err) {
    if (typeof Zotero !== "undefined" && typeof Zotero.logError === "function") {
      Zotero.logError(err as Error);
    }
    target.textContent = fallbackText ?? html;
  }
}
