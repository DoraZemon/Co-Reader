import type Addon from "../src/addon";
import type { createZToolkit } from "../src/utils/ztoolkit";

declare global {
  const __env__: "development" | "production";
  const _globalThis: {
    rootURI: string;
    addon: Addon;
    ztoolkit: ReturnType<typeof createZToolkit>;
    [key: string]: any;
  };
  const addon: Addon;
  const ztoolkit: ReturnType<typeof createZToolkit>;
}

export {};
