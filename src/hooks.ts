import { config } from "../package.json";
import { registerReaderIntegrations } from "./reader/readerHooks";
import { renderPreferencesPane } from "./ui/preferences";
import { renderProfileManagerWindow } from "./ui/profileManager";
import { createZToolkit } from "./utils/ztoolkit";

const STYLE_LINK_ID = "coreader-main-stylesheet";

async function onStartup(): Promise<void> {
  await Promise.all([
    Zotero.initializationPromise,
    Zotero.unlockPromise,
    Zotero.uiReadyPromise,
  ]);

  // 1. Register Preferences Pane
  addon.data.registeredPrefPaneID = await Zotero.PreferencePanes.register({
    pluginID: config.addonID,
    src: `${_globalThis.rootURI}content/preferences.xhtml`,
    label: "Co-Reader 伴读",
    image: `${_globalThis.rootURI}content/icons/favicon.svg`,
  });

  // 2. Register Item Pane / Reader Right Sidebar Section
  const sectionID = Zotero.ItemPaneManager.registerSection({
    paneID: "coreader-ai-sidebar",
    pluginID: config.addonID,
    header: {
      l10nID: "coreader-sidebar-header",
      icon: `${_globalThis.rootURI}content/icons/favicon.svg`,
    },
    sidenav: {
      l10nID: "coreader-sidebar-sidenav",
      icon: `${_globalThis.rootURI}content/icons/favicon.svg`,
    },
    onItemChange: ({ item, setEnabled }) => {
      const enabled = Boolean(
        item &&
          (item.isPDFAttachment?.() ||
            item.isRegularItem?.() ||
            item.isAttachment?.()),
      );
      setEnabled(enabled);
    },
    onDestroy: ({ body }) => addon.data.sidebar.unmount(body as unknown as HTMLElement),
    onRender: ({ body, item, doc, tabType }) => {
      const container = body as unknown as HTMLElement;
      addon.data.sidebar.renderShell(container, doc);
      if (item) {
        void addon.data.sidebar.mount(container, item, doc, tabType);
      }
    },
    onAsyncRender: async ({ body, item, doc, tabType }) => {
      if (!item) return;
      await addon.data.sidebar.mount(
        body as unknown as HTMLElement,
        item,
        doc,
        tabType,
      );
    },
  });
  addon.data.registeredSectionID = sectionID || undefined;

  // 3. Register PDF Reader selection popup & toolbar actions
  registerReaderIntegrations(config.addonID, {
    onQuoteToSidebar: (attachmentKey, quote) => {
      addon.data.sidebar.addQuoteToDraft(attachmentKey, quote);
    },
    onImageToSidebar: (attachmentKey, image) => {
      addon.data.sidebar.addImageToDraft(attachmentKey, image);
    },
    onRequestManualPin: (attachmentKey, reader) => {
      void addon.data.sidebar.startManualPinPlacement(attachmentKey, reader);
    },
  });

  await Promise.all(
    Zotero.getMainWindows().map((win) => onMainWindowLoad(win)),
  );

  addon.data.initialized = true;
}

async function onMainWindowLoad(win: _ZoteroTypes.MainWindow): Promise<void> {
  addon.data.ztoolkit = createZToolkit();

  win.MozXULElement?.insertFTLIfNeeded?.(`${config.addonRef}-addon.ftl`);

  const doc = win.document;
  if (doc && doc.documentElement && !doc.getElementById(STYLE_LINK_ID)) {
    const link = doc.createElementNS("http://www.w3.org/1999/xhtml", "link");
    link.id = STYLE_LINK_ID;
    link.setAttribute("rel", "stylesheet");
    link.setAttribute(
      "href",
      `chrome://${config.addonRef}/content/coreader.css`,
    );
    doc.documentElement.appendChild(link);
  }
}

async function onMainWindowUnload(win: Window): Promise<void> {
  win.document?.getElementById(STYLE_LINK_ID)?.remove();
}

function onShutdown(): void {
  if (addon.data.registeredSectionID) {
    Zotero.ItemPaneManager.unregisterSection(addon.data.registeredSectionID);
  }
  if (addon.data.registeredPrefPaneID) {
    Zotero.PreferencePanes.unregister(addon.data.registeredPrefPaneID);
  }
  addon.data.sidebar.destroy();
  addon.data.pinManager.destroy();
  addon.data.ztoolkit.unregisterAll();
  addon.data.alive = false;
  delete (Zotero as any)[config.addonInstance];
}

async function onPrefsEvent(
  type: string,
  data: { window?: Window },
): Promise<void> {
  if (type === "load" && data.window) {
    renderPreferencesPane(data.window);
  }
}

function onProfileManagerLoad(win: Window): void {
  renderProfileManagerWindow(win);
}

export default {
  onStartup,
  onMainWindowLoad,
  onMainWindowUnload,
  onShutdown,
  onPrefsEvent,
  onProfileManagerLoad,
};
