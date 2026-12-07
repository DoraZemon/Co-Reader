import type { ChatTurn } from "../types";
import { renderMarkdownWithMath } from "../utils/markdown";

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
  const parentID = attachmentItem.parentItemID || attachmentItem.id;
  const libraryID = attachmentItem.libraryID;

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
          `<blockquote><p><strong>[P.${q.pageNumber}]</strong> ${escapeHtml(q.text)}</p></blockquote>`,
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
  sections.push(renderMarkdownWithMath(assistantTurn.content));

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
