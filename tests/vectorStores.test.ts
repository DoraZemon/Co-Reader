import { afterEach, expect, it, vi } from "vitest";
import { createEmptyDocumentStore, createEmptySession } from "../src/services/storage";
import { modelOptions } from "../src/services/llm/modelOptions";
import {
  currentIndex,
  selectStore,
  validateIndex,
  VectorStores,
} from "../src/services/llm/vectorStores";
import { confirmIndexAction, runIndexAction } from "../src/ui/indexActions";
import type { ApiProfile, HostedIndex } from "../src/types";

const profile: ApiProfile = {
  id: "a",
  scopeId: "current",
  protocol: "responses",
  name: "Example",
  baseUrl: "https://example.test/v1",
  apiKey: "secret-token",
  models: ["m"],
};
const item = {
  key: "paper",
  isPDFAttachment: () => true,
  getFilePathAsync: async () => "/private/secret-name.pdf",
  getField: () => "Synthetic study",
} as unknown as Zotero.Item;
const uploaded = () =>
  Response.json({ id: "file-test", expires_at: Math.floor(Date.now() / 1000) + 604800 });
const created = () => Response.json({ id: "vs_managed" });
const ready = () =>
  Response.json({ id: "file-test", vector_store_id: "vs_managed", status: "completed" });
const deleted = (id: string) => Response.json({ id, deleted: true });
const failure = () => Response.json({ error: { message: "secret-token failed" } }, { status: 403 });
function setup(...responses: Response[]) {
  const mock = vi.fn(async (_url: string, _init: RequestInit) => {
    const result = responses.shift();
    if (!result) throw Error("unplanned request");
    return result;
  });
  vi.stubGlobal("fetch", mock);
  const io = {
    read: vi.fn(async () => new TextEncoder().encode("%PDF-1.7")),
    stat: vi.fn(async () => ({ size: 500 })),
  };
  vi.stubGlobal("IOUtils", io);
  const store = createEmptyDocumentStore("paper");
  const controller = new AbortController();
  const records: string[] = [];
  const save = async () => {
    records.push(JSON.stringify(store));
  };
  const client = new VectorStores(profile, store, save, controller.signal);
  const options = modelOptions(store.sessions[0], profile, "m");
  const params = {
    item,
    profile,
    store,
    save,
    options,
    pages: new Map(),
    signal: controller.signal,
    status: vi.fn(),
  };
  return { params, client, controller, store, options, io, mock, records };
}
afterEach(() => vi.unstubAllGlobals());

it("asks for upload and deletion separately, identifying the destination and retention", () => {
  const { store } = setup();
  const confirm = vi.fn(() => false);
  const doc = { defaultView: { confirm } } as unknown as Document;
  expect(confirmIndexAction(doc, profile, store, item, "list")).toBe(true);
  expect(confirm).not.toHaveBeenCalled();
  expect(confirmIndexAction(doc, profile, store, item, "upload")).toBe(false);
  expect(confirm.mock.calls[0][0]).toContain("https://example.test");
  expect(confirm.mock.calls[0][0]).toContain("7 天");
  expect(confirm.mock.calls[0][0]).toContain("收费");
  store.indexes = [
    { scope: "current", status: "completed", fileId: "file-test", storeId: "vs_managed" },
  ];
  expect(confirmIndexAction(doc, profile, store, item, "remove")).toBe(false);
  expect(confirm.mock.calls[1][0]).toContain("vs_managed");
  expect(confirm.mock.calls[1][0]).not.toContain(profile.apiKey);
});
it("uploads only PDF bytes with a generic name, saves both IDs and requests automatic expiry", async () => {
  const { mock, records, store, params, options } = setup(uploaded(), created(), ready());
  selectStore(options, "vs_library");
  await runIndexAction({ ...params, action: "upload" });
  expect(mock.mock.calls.map(([url, init]) => [url, init.method])).toEqual([
    ["https://example.test/v1/files", "POST"],
    ["https://example.test/v1/vector_stores", "POST"],
    ["https://example.test/v1/vector_stores/vs_managed/files/file-test", "GET"],
  ]);
  const form = mock.mock.calls[0][1].body as FormData;
  expect(form.get("purpose")).toBe("assistants");
  expect(form.get("expires_after[anchor]")).toBe("created_at");
  expect(form.get("expires_after[seconds]")).toBe("604800");
  expect((form.get("file") as File).name).toBe("paper.pdf");
  expect(await (form.get("file") as File).text()).toBe("%PDF-1.7");
  expect(mock.mock.calls[0][1].headers).not.toHaveProperty("Content-Type");
  expect(JSON.parse(String(mock.mock.calls[1][1].body))).toMatchObject({
    file_ids: ["file-test"],
    expires_after: { anchor: "last_active_at", days: 7 },
  });
  expect(records.map((r) => JSON.parse(r).indexes[0].status)).toEqual([
    "uploaded",
    "in_progress",
    "completed",
    "completed",
  ]);
  expect(records.join()).not.toMatch(/secret-token|secret-name|%PDF/);
  expect(options).toMatchObject({ files: true, storeIds: "vs_library, vs_managed" });
  expect(currentIndex(store, { ...profile, scopeId: "different" })).toBeUndefined();
});
it("blocks non-PDF, wrong attachment, invalid headers, oversized or already uploaded files", async () => {
  const { client, mock, io, store } = setup();
  await expect(client.upload({ ...item, key: "other" } as Zotero.Item)).rejects.toThrow("当前文献");
  await expect(client.upload({ ...item, isPDFAttachment: () => false } as Zotero.Item)).rejects.toThrow(
    "当前文献",
  );
  io.read.mockResolvedValueOnce(new TextEncoder().encode("not PDF"));
  await expect(client.upload(item)).rejects.toThrow("文件头");
  io.stat.mockResolvedValueOnce({ size: 513 * 1024 * 1024 });
  await expect(client.upload(item)).rejects.toThrow("512");
  store.indexes = [{ scope: "current", status: "uploaded", fileId: "file-test" }];
  await expect(client.upload(item)).rejects.toThrow("已有");
  expect(mock).not.toHaveBeenCalled();
});
it("lists only valid vector stores, paginates and does not send local files", async () => {
  const { params, mock, io } = setup(
    Response.json({
      data: [{ id: "vs_1", name: "test" }, { id: "vs_bad/../" }],
      has_more: true,
      last_id: "vs_1",
    }),
    Response.json({ data: [{ id: "vs_2", name: "second" }] }),
  );
  await runIndexAction({ ...params, action: "list" });
  await runIndexAction({ ...params, action: "more" });
  expect(params.pages.get("current").choices.map((c) => c.id)).toEqual(["vs_1", "vs_2"]);
  expect(mock.mock.calls[1][0]).toBe("https://example.test/v1/vector_stores?limit=100&after=vs_1");
  expect(io.read).not.toHaveBeenCalled();
  expect(params.options).toEqual({});
});
it("retains a partial upload for explicit resume without re-upload, and isolates provider errors", async () => {
  const { params, mock, store, options } = setup(uploaded(), failure(), created(), ready());
  await expect(runIndexAction({ ...params, action: "upload" })).rejects.toThrow("已隐藏");
  expect(store.indexes?.[0].status).toBe("uploaded");
  expect(options.files).toBeUndefined();
  await runIndexAction({ ...params, action: "resume" });
  expect(mock.mock.calls.filter(([url]) => url.endsWith("/files"))).toHaveLength(1);
  expect(store.indexes?.[0].status).toBe("completed");
});
it("never enables a failed, pending or expired managed index", async () => {
  const { params, store, options } = setup(
    uploaded(),
    created(),
    Response.json({ id: "file-test", status: "failed", last_error: { message: "invalid PDF" } }),
    ready(),
  );
  await expect(runIndexAction({ ...params, action: "upload" })).rejects.toThrow("invalid PDF");
  const index = store.indexes![0];
  expect(index.status).toBe("failed");
  expect(options.files).toBeUndefined();
  const selected = { protocol: "responses" as const, storeIds: index.storeId, files: true };
  expect(() => validateIndex(store, profile, selected)).toThrow("尚未就绪");
  await runIndexAction({ ...params, action: "check" });
  expect(index.status).toBe("completed");
  expect(options.files).toBeUndefined();
  index.expiresAt = 1;
  expect(() => validateIndex(store, profile, selected)).toThrow("过期");
  expect(() => validateIndex(store, profile, { ...selected, storeIds: "vs_other" })).not.toThrow();
});
it("deletes only the managed file and store, preserving other selections and allowing partial cleanup", async () => {
  const { client, mock, store, options } = setup(
    uploaded(),
    created(),
    deleted("vs_managed"),
    failure(),
    deleted("file-test"),
  );
  const index = await client.upload(item);
  await client.create(index);
  selectStore(options, "vs_other");
  selectStore(options, "vs_managed");
  const second = createEmptySession(item.key);
  store.sessions.push(second);
  const sameAccount = modelOptions(second, profile, "m");
  const otherAccount = modelOptions(second, { ...profile, scopeId: "other" }, "m");
  for (const value of [sameAccount, otherAccount]) selectStore(value, "vs_managed");
  await expect(client.remove(index)).rejects.toThrow("403");
  expect(index.storeId).toBeUndefined();
  expect(currentIndex(store, profile)?.fileId).toBe("file-test");
  expect(options.storeIds).toBe("vs_other");
  expect(sameAccount.files).toBe(false);
  expect(otherAccount.storeIds).toBe("vs_managed");
  await client.remove(index);
  expect(store.indexes).toEqual([]);
  expect(
    mock.mock.calls.filter(([_, i]) => i.method === "DELETE").map(([url]) => url.split("/").pop()),
  ).toEqual(["vs_managed", "file-test", "file-test"]);
});
it("rejects cross-account, untracked and malformed deletion requests", async () => {
  const { client, store, mock } = setup();
  const foreign: HostedIndex = {
    fileId: "file-test",
    storeId: "vs_other",
    scope: "other",
    status: "completed",
  };
  const malicious = { ...foreign, scope: "current", fileId: "file-a/../../other" };
  store.indexes = [foreign, malicious];
  for (const entry of [foreign, malicious, { ...foreign, scope: "current" }])
    await expect(client.remove(entry)).rejects.toThrow("不匹配");
  expect(mock).not.toHaveBeenCalled();
});
it("reports already missing resources without losing the remaining deletion", async () => {
  const { client, store } = setup(
    uploaded(),
    created(),
    Response.json({ error: { message: "not found" } }, { status: 404 }),
    deleted("file-test"),
  );
  const index = await client.upload(item);
  await client.create(index);
  expect(await client.remove(index)).toBe(false);
  expect(store.indexes).toEqual([]);
});
