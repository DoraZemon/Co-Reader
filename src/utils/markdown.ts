import MarkdownIt from "markdown-it";
import katex from "katex";

type RenderOptions = {
  /** In a Zotero note, use permanent PDF links instead of sidebar buttons. */
  notePageUrl?: (page: number) => string | null;
};

const md = new MarkdownIt({ html: false, linkify: true, breaks: true });
// Never fetch images embedded by a model. User screenshots are rendered separately.
md.renderer.rules.image = (tokens, index) =>
  md.utils.escapeHtml(tokens[index].content || "[图片]");
md.validateLink = (url) => /^https?:\/\//i.test(url);

// Parse citations and math as Markdown tokens, never by rewriting rendered HTML.
// Code spans, fenced code and link destinations stay literal.
md.inline.ruler.before("escape", "co_reader", (state, silent) => {
  const { src, pos, posMax } = state;
  const c = src[pos];
  if (c === "[" && !silent && !(state as typeof state & { linkLevel: number }).linkLevel) {
    const match = /^\[p\.?\s*([1-9]\d{0,5})\](?![([])/i.exec(src.slice(pos, posMax));
    if (!match) return false;
    state.push("cr_cite", "", 0).content = match[1];
    state.pos += match[0].length;
    return true;
  }
  if (c !== "$" && c !== "\\") return false;
  const open = c === "$" && src[pos + 1] !== "$" ? "$" : src.slice(pos, pos + 2);
  const close = open === "\\(" ? "\\)" : open === "\\[" ? "\\]" :
    open === "$" || open === "$$" ? open : null;
  if (!close) return false;
  const start = pos + open.length;
  let end = src.indexOf(close, start);
  while (end >= 0 && src[end - 1] === "\\") end = src.indexOf(close, end + close.length);
  if (end <= start || end + close.length > posMax) return false;
  const tex = src.slice(start, end);
  const display = open === "$$" || open === "\\[";
  if (!display && (tex.includes("\n") || /^\s|\s$/.test(tex))) return false;
  if (!silent) state.push(display ? "cr_display" : "cr_inline", "", 0).content = tex;
  state.pos = end + close.length;
  return true;
});

md.renderer.rules.cr_cite = (tokens, index, _options, env: RenderOptions) => {
  const page = tokens[index].content;
  if (env.notePageUrl) {
    const url = env.notePageUrl(Number(page));
    return url ? '<a href="' + md.utils.escapeHtml(url) + '">[P.' + page + ']</a>' : "[P." + page + "]";
  }
  return '<button type="button" class="cr-page-cite" data-page="' + page + '">P.' + page + "</button>";
};

md.renderer.rules.cr_inline = md.renderer.rules.cr_display = (tokens, index, _options, env: RenderOptions) => {
  const displayMode = tokens[index].type === "cr_display";
  const tex = tokens[index].content.trim();
  const escaped = md.utils.escapeHtml(tex);
  if (env.notePageUrl) {
    const delimiter = displayMode ? "$$" : "$";
    return '<span class="math">' + delimiter + escaped + delimiter + "</span>";
  }
  try {
    const math = katex.renderToString(tex, {
      displayMode, throwOnError: false, strict: "ignore", output: "html",
      trust: false, maxSize: 20, maxExpand: 500,
    });
    return displayMode ? '<span class="cr-math-block">' + math + "</span>" : math;
  } catch {
    return "<code>" + escaped + "</code>";
  }
};

export function renderMarkdownWithMath(source: string, options: RenderOptions = {}): string {
  return source ? md.render(source, options) : "";
}
