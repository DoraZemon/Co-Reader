import MarkdownIt from "markdown-it";
import katex from "katex";

const md = new MarkdownIt({
  html: false,
  linkify: true,
  breaks: true,
});

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function renderKatexSafe(tex: string, displayMode: boolean): string {
  try {
    return katex.renderToString(tex.trim(), {
      displayMode,
      throwOnError: false,
      strict: "ignore",
      output: "html",
    });
  } catch {
    return `<code class="cr-math-fallback">${escapeHtml(tex)}</code>`;
  }
}

/**
 * Renders Markdown with block ($$...$$, \[...\]) and inline ($...$, \(...\))
 * LaTeX formulas into sanitized HTML while preserving fenced code blocks.
 */
export function renderMarkdownWithMath(source: string): string {
  if (!source) return "";

  const placeholders: string[] = [];
  const stash = (html: string): string => {
    const idx = placeholders.length;
    placeholders.push(html);
    return `@@CR_TOKEN_${idx}@@`;
  };

  // 1. Protect fenced code blocks and inline code so $ inside code is untouched
  let text = source.replace(/```[\s\S]*?```/g, (block) => {
    return stash(md.render(block));
  });
  text = text.replace(/`[^`\n]+`/g, (inlineCode) => {
    return stash(md.renderInline(inlineCode));
  });

  // 2. Block math: $$...$$ or \[...\]
  text = text.replace(/\$\$([\s\S]+?)\$\$/g, (_m, tex: string) => {
    return `\n\n${stash(`<div class="cr-math-block">${renderKatexSafe(tex, true)}</div>`)}\n\n`;
  });
  text = text.replace(/\\\[([\s\S]+?)\\\]/g, (_m, tex: string) => {
    return `\n\n${stash(`<div class="cr-math-block">${renderKatexSafe(tex, true)}</div>`)}\n\n`;
  });

  // 3. Inline math: \(...\) and $...$
  text = text.replace(/\\\((.+?)\\\)/g, (_m, tex: string) => {
    return stash(`<span class="cr-math-inline">${renderKatexSafe(tex, false)}</span>`);
  });
  text = text.replace(
    /(^|[^\\$])\$([^\n$]+?)\$/g,
    (_m, prefix: string, tex: string) => {
      return `${prefix}${stash(`<span class="cr-math-inline">${renderKatexSafe(tex, false)}</span>`)}`;
    },
  );

  // 4. Render markdown
  let html = md.render(text);

  // 5. Restore placeholders
  html = html.replace(/@@CR_TOKEN_(\d+)@@/g, (_m, idxStr: string) => {
    return placeholders[Number(idxStr)] ?? "";
  });

  // 6. Highlight [P.12] page citations as clickable badges
  html = html.replace(
    /\[(?:P|p)\.?\s*(\d+)\]/g,
    `<button type="button" class="cr-page-cite" data-page="$1">P.$1</button>`,
  );

  return html;
}
