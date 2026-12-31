import type { ChatSession, ChatTurn } from "../types";
import { renderMarkdownWithMath } from "../utils/markdown";
import { answerMarkdown } from "./llm/citations";

function pageUrl(item: Zotero.Item, page: number): string | null {
  if (!item.isPDFAttachment() || !Number.isSafeInteger(page) || page < 1) return null;
  let scope = "library";
  if (item.libraryID !== Zotero.Libraries.userLibraryID) {
    const group = Zotero.Groups.getGroupIDFromLibraryID(item.libraryID);
    if (!group) return null;
    scope = "groups/" + group;
  }
  return "zotero://open-pdf/" + scope + "/items/" + item.key + "?page=" + page;
}

export function sessionMarkdown(session: ChatSession, item: Zotero.Item): string {
  const lines = ["# " + session.title];
  const pages = new Set<number>();
  for (const turn of session.turns) {
    lines.push(turn.role === "user" ? "## 提问" : "## 回答");
    for (const q of turn.quotes ?? []) {
      pages.add(q.pageNumber);
      lines.push("> [P." + q.pageNumber + "] " + q.text.replace(/\r?\n/g, "\n> "));
    }
    for (const image of turn.images ?? []) {
      if (image.pageNumber) pages.add(image.pageNumber);
      lines.push("（附图已省略）");
    }
    lines.push(answerMarkdown(turn));
    renderMarkdownWithMath(turn.content, { notePageUrl: page => {
      pages.add(page);
      return null;
    } });
  }
  const sources = [...pages].sort((a,b) => a-b).map(page => {
    const url = pageUrl(item, page);
    return url ? "[P." + page + "](" + url + ")" : "";
  }).filter(Boolean);
  if (sources.length) lines.push("## 返回原文", sources.join(" · "));
  return lines.join("\n\n");
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/**
 * Saves an assistant reply (plus optional preceding user prompt & quotes)
 * as a native Zotero child note under the parent item of the given attachment.
 */
export async function saveTurnAsZoteroNote(params: {
  attachmentItem: Zotero.Item;
  assistantTurn: ChatTurn;
  userTurn?: ChatTurn;
}): Promise<Zotero.Item> {
  const { attachmentItem, assistantTurn, userTurn } = params;
  const parentID = attachmentItem.parentItemID || (attachmentItem.isRegularItem() ? attachmentItem.id : null);
  const libraryID = attachmentItem.libraryID;

  const notePageUrl = (page: number) => pageUrl(attachmentItem, page);
  const sections: string[] = [];
  sections.push(
    `<h2>Co-Reader 伴读笔记</h2>`,
    `<p style="color:#666;font-size:0.9em;">保存时间：${new Date().toLocaleString()}</p>`,
  );

  if (userTurn) {
    if (userTurn.quotes && userTurn.quotes.length > 0) {
      sections.push(`<h3>引用原文</h3>`);
      for (const q of userTurn.quotes) {
        sections.push(
          `<blockquote>${renderMarkdownWithMath("[P." + q.pageNumber + "]", { notePageUrl })}<p>${escapeHtml(q.text)}</p></blockquote>`,
        );
      }
    }
    if (userTurn.content.trim()) {
      sections.push(
        `<h3>提问</h3><p>${escapeHtml(userTurn.content).replace(/\n/g, "<br/>")}</p>`,
      );
    }
  }

  sections.push(`<h3>AI 回答</h3>`);
  sections.push(renderMarkdownWithMath(answerMarkdown(assistantTurn), { notePageUrl }));

  const note = new Zotero.Item("note");
  note.libraryID = libraryID;
  if (parentID) {
    note.parentID = parentID;
  }
  note.setNote(`<div class="coreader-note">${sections.join("\n")}</div>`);
  note.addTag("Co-Reader");
  await note.saveTx();
  return note;
}
