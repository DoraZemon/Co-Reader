import type { AnswerSource, ChatTurn } from "../../types";
import { getMainWindow } from "../../utils/runtime";

/** Provider annotations are untrusted, including those stored in old transcripts. */
export function webSource(url: unknown, title?: unknown): AnswerSource | null {
  if (typeof url !== "string" || !/^https?:\/\//i.test(url) || /[\u0000-\u001f\\]/.test(url))
    return null;
  try {
    const parsed = new (getMainWindow().URL)(url);
    if (!parsed.hostname || parsed.username || parsed.password) return null;
    const label = typeof title === "string" && title.trim() ? title.trim() : parsed.hostname;
    return { kind: "web", url: parsed.href, title: label.slice(0, 250) };
  } catch {
    return null;
  }
}

export function fileSource(raw: any): AnswerSource | null {
  if (!raw || typeof raw.file_id !== "string" || !raw.file_id) return null;
  return {
    kind: "file",
    fileId: raw.file_id,
    title: typeof raw.filename === "string" && raw.filename ? raw.filename.slice(0, 250) : raw.file_id,
  };
}

function identity(source: AnswerSource) {
  return source.kind === "web" ? source.url : source.fileId;
}

export function addSource(sources: AnswerSource[], source: AnswerSource | null, offset?: number) {
  if (!source) return;
  let entry = sources.find((s) => s.kind === source.kind && identity(s) === identity(source));
  if (!entry) {
    entry = source;
    sources.push(entry);
  }
  if (offset !== undefined) {
    const offsets = (entry.offsets ??= []);
    if (!offsets.includes(offset)) offsets.push(offset);
  }
}

/** API offsets are relative to an individual output_text part, in Unicode characters. */
export function collectAnnotations(
  sources: AnswerSource[],
  annotations: unknown,
  text: string,
  base = 0,
) {
  if (!Array.isArray(annotations) || !annotations.length) return;
  const positions = [0];
  for (const ch of text) positions.push(positions[positions.length - 1] + ch.length);
  for (const annotation of annotations) {
    const data = annotation?.url_citation ?? annotation;
    const isFile = annotation?.type === "file_citation";
    if (!isFile && annotation?.type !== "url_citation") continue;
    const source = isFile ? fileSource(data) : webSource(data.url, data.title);
    const index = isFile ? data.index : data.end_index;
    const end = Number.isInteger(index) ? positions[index] : undefined;
    const start = Number.isInteger(data.start_index) ? positions[data.start_index] : undefined;
    if (
      source?.kind === "web" &&
      start !== undefined &&
      end !== undefined &&
      text.slice(start, end).includes("](") &&
      text.slice(start, end).includes(data.url)
    ) {
      // The provider already included the clickable citation in the text.
      addSource(sources, source);
      continue;
    }
    addSource(sources, source, base + (end ?? text.length));
  }
}

function label(text: string) {
  return text.replace(/\s+/g, " ").replace(/[\\[\]*_$<>~\x60&]/g, "\\$&");
}

function sourceLink(source: AnswerSource, index: number, compact: boolean) {
  const name = label(source.title);
  if (source.kind === "file") return compact ? "【文件 " + index + "】" : "文件 · " + name;
  const safe = webSource(source.url);
  if (safe?.kind !== "web") return "";
  return "[" + (compact ? "↗ " + index : name) + "](<" + safe.url + ">)";
}

/** Keep generated citations out of follow-up prompts. The source list also covers
 * models that return only a title + URL or offsets inside Markdown markup. */
export function answerMarkdown(turn: Pick<ChatTurn, "content" | "sources">): string {
  const { content, sources } = turn;
  if (!sources?.length) return content;
  const markers = new Map<number, string[]>();
  const list: string[] = [];
  sources.forEach((source, i) => {
    const link = sourceLink(source, i + 1, false);
    if (!link) return;
    list.push(i + 1 + ". " + link);
    for (const pos of source.offsets ?? []) {
      if (!Number.isInteger(pos) || pos < 0 || pos > content.length) continue;
      const before = content.slice(0, pos);
      const line = before.slice(before.lastIndexOf("\n") + 1);
      if (
        (before.match(/^\s*(?:`{3,}|~{3,})/gm)?.length ?? 0) % 2 ||
        (line.match(/`/g)?.length ?? 0) % 2 ||
        (line.match(/\$/g)?.length ?? 0) % 2 ||
        /\]\([^)]*$/.test(line) ||
        /\[[^\]]*$/.test(line)
      )
        continue;
      const entries = markers.get(pos) ?? [];
      entries.push(sourceLink(source, i + 1, true));
      markers.set(pos, entries);
    }
  });
  if (!list.length) return content;
  let rendered = content;
  for (const [position, entries] of [...markers].sort(([a], [b]) => b - a)) {
    rendered = rendered.slice(0, position) + " " + entries.join(" ") + rendered.slice(position);
  }
  return rendered + "\n\n**参考来源**\n\n" + list.join("\n");
}
