import type { ApiProfile, DocumentStoreData, HostedIndex, ModelOptions } from "../../types";
import { getIOUtils, getMainWindow } from "../../utils/runtime";
import { profileScope, splitList, vectorIds } from "./modelOptions";
import { ApiError, apiRequest, errorText } from "./transport";

export interface StoreChoice {
  id: string;
  name: string;
  status: string;
}

const DAYS = 7;
const SECONDS = DAYS * 24 * 60 * 60;
const fileIdPattern = /^file[-_][a-zA-Z0-9_-]+$/;
const storeIdPattern = /^vs[-_][a-zA-Z0-9_-]+$/;

export function currentIndex(store: DocumentStoreData, profile: ApiProfile) {
  return store.indexes?.find((index) => index.scope === profileScope(profile));
}

export function validateIndex(store: DocumentStoreData, profile: ApiProfile, options: ModelOptions) {
  if (options.protocol !== "responses" || !options.files) return;
  const index = currentIndex(store, profile);
  if (!index?.storeId || !vectorIds(options.storeIds).includes(index.storeId)) return;
  if (index.status !== "completed") throw new Error("当前 PDF 的云端索引尚未就绪，请先刷新状态。");
  if (index.expiresAt && index.expiresAt <= Date.now())
    throw new Error("当前 PDF 的云端文件已过期，请清理后重新建立索引。");
}

export function selectStore(options: ModelOptions, id: string) {
  if (!storeIdPattern.test(id)) throw new Error("向量库 ID 无效。");
  options.storeIds = [...new Set([...splitList(options.storeIds), id])].join(", ");
  options.files = true;
}

/** Only explicit user actions call these methods. No model can upload, enumerate or delete files. */
export class VectorStores {
  constructor(
    private profile: ApiProfile,
    private store: DocumentStoreData,
    private save: () => Promise<void>,
    private signal: AbortSignal,
  ) {}

  private async request(path: string, method = "GET", body?: FormData | string) {
    return apiRequest(this.profile, path, { method, body, signal: this.signal }, async (response) => {
      const data: any = await response.json();
      if (data?.error) throw new Error(data.error.message || "云端操作失败");
      return data;
    });
  }

  async list(after?: string): Promise<{ choices: StoreChoice[]; next?: string }> {
    if (after && !storeIdPattern.test(after)) throw new Error("无效的分页参数。");
    const data = await this.request("vector_stores?limit=100" + (after ? "&after=" + after : ""));
    if (!Array.isArray(data?.data)) throw new Error("未收到向量库列表，请检查服务商是否支持文件检索。");
    const choices: StoreChoice[] = data.data
      .filter((row: any) => typeof row?.id === "string" && storeIdPattern.test(row.id))
      .map((row: any) => ({
        id: row.id,
        name: String(row.name || "").slice(0, 100),
        status: String(row.status ?? ""),
      }));
    const last = data.last_id ?? choices[choices.length - 1]?.id;
    return {
      choices,
      next: data.has_more && last !== after && storeIdPattern.test(last) ? last : undefined,
    };
  }

  private assertOwned(index: HostedIndex) {
    if (
      index !== currentIndex(this.store, this.profile) ||
      !fileIdPattern.test(index.fileId) ||
      (index.storeId !== undefined && !storeIdPattern.test(index.storeId))
    ) {
      throw new Error("当前账号或文献不匹配，已停止操作。");
    }
  }

  async upload(item: Zotero.Item): Promise<HostedIndex> {
    if (currentIndex(this.store, this.profile)) throw new Error("此 PDF 已有云端记录，请先检查或清理。");
    if (this.store.attachmentKey !== item.key || !item.isPDFAttachment()) {
      throw new Error("只能上传当前文献的 PDF 附件。");
    }
    const path = await item.getFilePathAsync();
    const io = getIOUtils();
    if (!path || !io) throw new Error("请先将 PDF 下载到本机。");
    const stat = await io.stat(path);
    if ((stat.size ?? 0) > 512 * 1024 * 1024) throw new Error("上传文件不能大于 512 MB。");
    const header = await io.read(path, { maxBytes: 1024 });
    if (!String.fromCharCode(...header).includes("%PDF-"))
      throw new Error("附件没有有效的 PDF 文件头。");

    const win = getMainWindow();
    const blob =
      typeof win.File?.createFromFileName === "function"
        ? await win.File.createFromFileName(path, { type: "application/pdf" })
        : new win.Blob([await io.read(path)], { type: "application/pdf" });
    const form: FormData = new win.FormData();
    form.append("purpose", "assistants");
    form.append("expires_after[anchor]", "created_at");
    form.append("expires_after[seconds]", String(SECONDS));
    form.append("file", blob, "paper.pdf");
    const file = await this.request("files", "POST", form);
    if (typeof file?.id !== "string" || !fileIdPattern.test(file.id)) {
      throw new Error("未收到有效的文件 ID，请在服务商后台检查是否已上传。");
    }
    const index: HostedIndex = {
      scope: profileScope(this.profile),
      fileId: file.id,
      status: "uploaded",
      expiresAt: file.expires_at ? Number(file.expires_at) * 1000 : Date.now() + SECONDS * 1000,
    };
    // Save every returned ID before the next operation so failures can be cleaned up.
    (this.store.indexes ??= []).push(index);
    await this.save();
    return index;
  }

  async create(index: HostedIndex) {
    this.assertOwned(index);
    if (index.storeId) throw new Error("该文件已有索引。");
    const data = await this.request(
      "vector_stores",
      "POST",
      JSON.stringify({
        name: "Co-Reader · " + index.fileId.slice(-8),
        file_ids: [index.fileId],
        expires_after: { anchor: "last_active_at", days: DAYS },
      }),
    );
    if (typeof data?.id !== "string" || !storeIdPattern.test(data.id)) {
      throw new Error("未收到有效的向量库 ID，请在服务商后台检查。");
    }
    index.storeId = data.id;
    index.status = "in_progress";
    await this.save();
  }

  async refresh(index: HostedIndex) {
    this.assertOwned(index);
    if (!index.storeId) throw new Error("尚未建立索引。");
    const result = await this.request("vector_stores/" + index.storeId + "/files/" + index.fileId);
    if (
      result?.id !== index.fileId ||
      (result.vector_store_id && result.vector_store_id !== index.storeId)
    ) {
      throw new Error("未收到对应的索引状态。");
    }
    if (result.status === "completed" || result.status === "in_progress") {
      if (index.status !== result.status) {
        index.status = result.status;
        await this.save();
      }
      return result.status === "completed";
    }
    index.status = "failed";
    await this.save();
    throw new Error(
      "云端文件处理失败。" + errorText(result.last_error?.message || result.status, this.profile),
    );
  }

  private async removeRemote(path: string, id: string) {
    try {
      const deleted = await this.request(path + "/" + id, "DELETE");
      if (deleted?.id !== id || deleted.deleted !== true) throw new Error("服务商没有确认删除 " + id);
      return true;
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) return false;
      throw error;
    }
  }

  async remove(index: HostedIndex) {
    this.assertOwned(index);
    let confirmed = true;
    if (index.storeId) {
      const id = index.storeId;
      confirmed = await this.removeRemote("vector_stores", id);
      for (const session of this.store.sessions) {
        for (const entry of session.modelOptions ?? []) {
          if (entry.scope !== index.scope) continue;
          const ids = splitList(entry.options.storeIds);
          if (!ids.includes(id)) continue;
          entry.options.storeIds = ids.filter((other) => other !== id).join(", ");
          if (!entry.options.storeIds) entry.options.files = false;
        }
      }
      delete index.storeId;
      index.status = "uploaded";
      await this.save();
    }
    const fileDeleted = await this.removeRemote("files", index.fileId);
    this.store.indexes = this.store.indexes?.filter((value) => value !== index);
    await this.save();
    return confirmed && fileDeleted;
  }
}
