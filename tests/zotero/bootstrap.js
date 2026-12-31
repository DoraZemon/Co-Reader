/* Test-only companion add-on. run.py supplies a temporary work directory and port. */
function startup() {
  run().catch((error) => Zotero.logError(error));
}

async function run() {
  await Zotero.uiReadyPromise;
  if (Zotero.DataDirectory.dir !== work + "/home/Zotero") throw Error("Test profile required");
  const win = Zotero.getMainWindow();
  const doc = win.document;
  const wait = (ms) => Zotero.Promise.delay(ms);
  const log = (s) => win.IOUtils.writeUTF8(work + "/result", s + "\n", { mode: "appendOrCreate" });
  const check = (ok, msg) => {
    if (!ok) throw Error(msg);
  };
  async function until(test, msg) {
    for (let i = 0; i < 100; i++) {
      if (test()) return;
      await wait(100);
    }
    throw Error("Timed out waiting for " + msg);
  }
  function click(container, text) {
    const button = [...container.querySelectorAll("button")].find((b) => b.textContent === text);
    check(button && !button.disabled, "No active button " + text);
    button.click();
  }
  let main;
  try {
    await until(() => Zotero.CoReader?.data.initialized, "Co-Reader");
    const cr = Zotero.CoReader.data;
    await log("Zotero " + Zotero.version);
    const pref = "extensions.zotero.coreader.profiles";
    const mock = {
      id: "mock",
      name: "本地演示",
      baseUrl: "http://127.0.0.1:" + port + "/v1",
      models: ["reader-test", "other"],
      apiKey: "",
    };
    Zotero.Prefs.set(pref, JSON.stringify([mock]), true);

    const editor = win.openDialog(
      "chrome://coreader/content/profileManager.xhtml",
      "_blank",
      "chrome,dialog=no,resizable,width=950,height=680",
    );
    await until(() => editor.document.getElementById("pm-list"), "manager");
    Zotero.CoReader.hooks.onProfileManagerLoad(editor);
    const protocol = editor.document.getElementById("pm-protocol");
    check(protocol.value === "chat", "legacy profile defaults to Chat");
    protocol.value = "responses";
    protocol.dispatchEvent(new editor.Event("change", { bubbles: true }));
    check(editor.document.body.textContent.includes("/v1/responses"), "request preview");
    click(editor.document, "测试连接");
    await until(() => editor.document.body.textContent.includes("连接成功"), "Responses test");
    click(editor.document, "保存并使用");
    await until(
      () => JSON.parse(Zotero.Prefs.get(pref, true))[0]?.protocol === "responses",
      "profile save",
    );
    editor.close();
    await log("ok profile migration, connection and API selection");

    const item = await Zotero.Attachments.importFromFile({ file: work + "/paper.pdf" });
    const reader = await Zotero.Reader.open(item.id);
    await reader._initPromise;
    await wait(1400);
    const pane = doc.getElementById("zotero-context-pane-inner");
    pane.collapsed = false;
    win.resizeTo(1280, 920);
    await wait(600);
    const details = pane._getItemContext?.(win.Zotero_Tabs.selectedID);
    await details?.scrollToPane(cr.registeredSectionID, "instant");
    const findHost = () =>
      [...cr.sidebar.mounts].find(([c, b]) => b.key === item.key && pane.contains(c))?.[0];
    await until(() => findHost()?.querySelector(".cr-generation"), "sidebar");
    const host = findHost();
    click(host, "独立窗口");
    const w = cr.sidebar.windows.get(item.key);
    await until(() => w.document.querySelector("#cr-window .cr-generation"), "floating window");
    main = w.document.getElementById("cr-window");
    const field = (k) => main.querySelector('[name="' + k + '"]');
    async function set(k, v) {
      const f = field(k);
      check(f && !f.disabled, "missing " + k);
      f.value = v;
      check(f.value === v, "invalid value for " + k);
      f.dispatchEvent(new w.Event("change", { bubbles: true }));
      await wait(150);
    }
    const show = async () => {
      main.querySelector(".cr-generation").open = true;
      await wait(150);
    };
    const idle = async () => {
      await wait(250);
      await until(() => !cr.sidebar.activeAbort.has(item.key), "operation");
      await wait(150);
    };
    const store = await cr.storage.load(item.key);
    await show();
    w.resizeTo(320, 705);
    await wait(250);
    check(main.scrollWidth <= main.clientWidth + 1, "narrow layout overflow");
    w.resizeTo(510, 760);
    check(field("web").value === "" && field("files").value === "", "default search off");
    await set("web", "web_search");
    await set("files", "true");
    await set("searchPolicy", "file");
    await set("domains", "example.org");
    click(main, "精读");
    click(main, "发送");
    await idle();
    check(
      !store.sessions[0].turns.length && main.querySelector("textarea").value,
      "invalid library must keep draft",
    );
    click(main, "获取向量库");
    await idle();
    await set("storePicker", "vs_library");
    let confirmations = 0;
    w.confirm = () => {
      confirmations++;
      return false;
    };
    click(main, "上传并索引当前 PDF");
    await idle();
    check(confirmations === 1 && !store.indexes, "rejected upload");
    w.confirm = () => {
      confirmations++;
      return true;
    };
    click(main, "上传并索引当前 PDF");
    await idle();
    check(store.indexes?.[0]?.status === "completed", "upload + index");
    check(field("storeIds").value === "vs_library, vs_test", "both stores selected");
    await log("ok narrow window, draft, consent, upload and indexing");

    click(main, "发送");
    await idle();
    const turns = store.sessions[0].turns;
    check(turns.length === 2, "answer");
    check(main.querySelectorAll(".cr-tool-item").length === 3, "three tool records");
    check(
      main.querySelector(".cr-msg-body .cr-page-cite") &&
        main.querySelector('.cr-msg-body a[href="https://example.org/study"]'),
      "page and web links",
    );
    check(!JSON.stringify(store).includes("opaque-test"), "opaque state persisted");
    click(main, "📝 存为笔记");
    await until(() => main.textContent.includes("已存笔记"), "Zotero note");
    const note = (await Zotero.Items.getAll(item.libraryID)).find(
      (entry) => entry.isNote() && entry.hasTag("Co-Reader"),
    );
    check(
      note &&
        note.getNote().includes("https://example.org/study") &&
        note.getNote().includes("paper.pdf") &&
        note.getNote().includes("zotero://open-pdf"),
      "note citations",
    );
    await log("ok Responses stream, local PDF, web & file sources, native note");
    await show();
    await set("protocol", "chat");
    click(main, "解读");
    click(main, "发送");
    await idle();
    check(main.textContent.includes("mock failure"), "expected provider error");
    const pins = store.pins.length;
    click(main, "重试上题");
    await idle();
    check(
      main.textContent.includes("兼容模式回答正常") && turns.length === 4 && store.pins.length === pins,
      "retry",
    );
    await show();
    await set("protocol", "responses");
    click(main, "清理云端");
    await idle();
    check(!store.indexes.length && field("storeIds").value === "vs_library", "managed index cleanup");
    click(main, "收回侧栏");
    await until(() => host.textContent.includes("兼容模式回答正常"), "dock");
    await log("ok Chat retry, selective cleanup and dock");
    await log("PASS");
  } catch (error) {
    await log(error + " " + error.stack);
    if (main) await log(main.textContent.slice(-1100));
  }
  await wait(1200);
  Zotero.Utilities.Internal.quit();
}
