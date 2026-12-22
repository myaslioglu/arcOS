import { ArrowLeftRight } from "lucide-react";
import type { AppManifest } from "@arcos/shell";

export const swap: AppManifest = {
  id: "swap",
  name: "Swap",
  blurb: "USDC, EURC and cirBTC",
  icon: ArrowLeftRight,
  category: "trade",
  window: { w: 420, h: 480 },
  // zod's eval is turned off before the window brings Circle's App Kit in (lib/zod-jitless.ts).
  load: () => import("@/lib/zod-jitless").then(() => import("./Window")),
  requiresWallet: true,
  release: "r0",
  pinned: true,
};
