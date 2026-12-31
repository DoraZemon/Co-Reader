import { config } from "../package.json";
import hooks from "./hooks";
import { createZToolkit } from "./utils/ztoolkit";
import { LocalDocumentStorage } from "./services/storage";
import { PdfPinOverlayManager } from "./reader/pinOverlay";

import { CoReaderSidebarController } from "./ui/sidebar";

class Addon {
  public data: {
    alive: boolean;
    config: typeof config;
    env: "development" | "production";
    initialized: boolean;
    ztoolkit: ReturnType<typeof createZToolkit>;
    storage: LocalDocumentStorage;
    pinManager: PdfPinOverlayManager;
    sidebar: CoReaderSidebarController;
    registeredSectionID?: string;
    registeredPrefPaneID?: string;
  };
  public hooks: typeof hooks;

  constructor() {
    const storage = new LocalDocumentStorage();
    let sidebar!: CoReaderSidebarController;

    const pinManager = new PdfPinOverlayManager({
      onPinDoubleClick: (pin, key) => void sidebar.focusMessageFromPin(pin, key),
      onPinRemove: (pin, key) => void sidebar.removePin(key, pin),
    });

    sidebar = new CoReaderSidebarController(storage, pinManager);

    this.data = {
      alive: true,
      config,
      env: typeof __env__ !== "undefined" ? __env__ : "production",
      initialized: false,
      ztoolkit: createZToolkit(),
      storage,
      pinManager,
      sidebar,
    };
    this.hooks = hooks;
  }
}

export default Addon;
