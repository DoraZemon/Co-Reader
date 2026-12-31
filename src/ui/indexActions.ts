import type { ApiProfile, DocumentStoreData, ModelOptions } from "../types";
import { profileScope } from "../services/llm/modelOptions";
import { currentIndex, selectStore, VectorStores, type StoreChoice } from "../services/llm/vectorStores";
import { getMainWindow } from "../utils/runtime";
import { apiUrl } from "../services/llm/transport";

export type IndexAction = "list" | "more" | "upload" | "resume" | "check" | "remove";
export type StorePage = { choices: StoreChoice[]; next?: string };

export function confirmIndexAction(
  doc: Document,
  profile: ApiProfile,
  store: DocumentStoreData,
  item: Zotero.Item,
  action: IndexAction,
) {
  if (action === "list" || action === "more" || action === "check") return true;
  const index = currentIndex(store, profile);
  const destination = new (getMainWindow().URL)(apiUrl(profile.baseUrl, "files"));
  if (!/^https?:$/.test(destination.protocol) || destination.username || destination.password) {
    throw new Error("请检查服务商地址。");
  }
  const provider = profile.name + "（" + destination.origin + "）";
  if (action === "remove") {
    if (!index) throw new Error("没有可清理的文件。");
    return doc.defaultView?.confirm(
      [
        "确定删除 " + provider + " 上的临时资源？",
        index.storeId,
        index.fileId,
        "删除不可撤销，也会影响其他使用该文件的向量库。Zotero 原件和本地对话将保留。",
      ]
        .filter(Boolean)
        .join("\n"),
    );
  }
  const message =
    action === "upload"
      ? "将当前完整 PDF 以 paper.pdf 上传至 " + provider + "，建立向量库并启用文件检索？"
      : "在 " + provider + " 上为已上传的文件建立向量库并启用文件检索？";
  return doc.defaultView?.confirm(
    [
      message,
      String(item.getField("title") || item.key),
      "文件内容可能包含个人信息。上传、存储与检索可能收费。",
      "请求文件创建 7 天后过期，向量库最后使用 7 天后过期。实际保留期限由服务商决定，可手动清理。",
      destination.protocol === "http:" ? "注意，当前连接使用明文 HTTP。" : "",
    ]
      .filter(Boolean)
      .join("\n\n"),
  );
}

function waitForIndex(signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    const win = getMainWindow();
    const cancel = () => {
      win.clearTimeout(timer);
      reject(new Error("已停止等待"));
    };
    const timer = win.setTimeout(() => {
      signal.removeEventListener("abort", cancel);
      resolve();
    }, 1500);
    if (signal.aborted) cancel();
    else signal.addEventListener("abort", cancel, { once: true });
  });
}

export async function runIndexAction(params: {
  profile: ApiProfile;
  store: DocumentStoreData;
  options: ModelOptions;
  item: Zotero.Item;
  action: IndexAction;
  pages: Map<string, StorePage>;
  save: () => Promise<void>;
  signal: AbortSignal;
  status: (message: string) => void;
}): Promise<string> {
  const { profile, store, options, item, action, pages, save, signal, status } = params;
  const client = new VectorStores(profile, store, save, signal);
  const scope = profileScope(profile);
  if (action === "list" || action === "more") {
    status("正在获取向量库…");
    const previous = action === "more" ? pages.get(scope) : undefined;
    const page = await client.list(previous?.next);
    const choices = [...(previous?.choices ?? []), ...page.choices];
    pages.set(scope, { choices, next: page.next });
    return choices.length ? "请选择要加入的向量库。" : "此账号暂无向量库。";
  }
  let index = currentIndex(store, profile);
  if (action === "upload") {
    status("正在上传当前 PDF…");
    index = await client.upload(item);
  }
  if (!index) throw new Error("找不到此文件的云端记录。");
  if (action === "remove") {
    status("正在删除云端资源…");
    pages.delete(scope);
    return (await client.remove(index))
      ? "已删除临时向量库和云端文件。"
      : "服务商报告部分资源不存在，已清理本地记录。请在服务商后台核实。";
  }
  if (!index.storeId && action !== "check") {
    status("正在建立向量库…");
    await client.create(index);
    pages.delete(scope);
  }
  status("正在等待云端索引就绪…");
  const checks = action === "check" ? 1 : 12;
  for (let i = 0; i < checks; i++) {
    if (i) await waitForIndex(signal);
    if (await client.refresh(index)) {
      if (action === "check") return "PDF 已就绪，可选择「使用此索引」。";
      if (signal.aborted || !index.storeId) throw new Error("已停止等待");
      selectStore(options, index.storeId);
      await save();
      return "当前 PDF 的云端索引已就绪，文件检索已开启。";
    }
  }
  return "云端仍在处理，请稍后刷新索引状态。";
}
