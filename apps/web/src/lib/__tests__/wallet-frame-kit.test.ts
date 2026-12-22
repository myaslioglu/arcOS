import { describe, expect, it } from "vitest";
import { classifyBridgeFailure } from "@/apps/bridge/session";
import { classifySwapFailure } from "@/apps/swap/session";
import { EMBEDDED_FRAME_MESSAGE, isEmbeddedFrameRefusal } from "../wallet-frame";
import { refusedSend, refusedSwitch, stubNoNetwork } from "./fixtures/kit-send";

const TEXT =
  "Request blocked: embedded frames are not allowed for this origin. For your security, 4rcos.com can't make this request from an embedded frame.";

// Circle's real adapter refuses the send (fixtures/kit-send.ts); it makes no network request.
stubNoNetwork();

describe("a refusal at the send, through Circle's own adapter", () => {
  // With no code, the kit reports an RPC endpoint error whose own code is 4001, which its isUserCancellationError
  // reads as a cancellation. The wallet's words sit under cause.trace.rawError.
  it.each([
    ["an Error with no code", () => new Error(TEXT)],
    ["a bare string", () => TEXT],
  ])("is recognized from %s, and Swap and Bridge say to reload rather than 'Cancelled.'", async (_shape, refuse) => {
    const err = await refusedSend(refuse);
    expect(isEmbeddedFrameRefusal(err)).toBe(true);
    expect(classifySwapFailure(err)).toBe(EMBEDDED_FRAME_MESSAGE);
    expect(classifyBridgeFailure(err, "Check the explorer.")).toBe(EMBEDDED_FRAME_MESSAGE);
  });

  it.each([4100, 4001])("is recognized under code %i", async (code) => {
    expect(isEmbeddedFrameRefusal(await refusedSend(() => ({ code, message: TEXT })))).toBe(true);
  });

  it("leaves another failure alone", async () => {
    expect(isEmbeddedFrameRefusal(await refusedSend(() => new Error("boom")))).toBe(false);
  });

  it("still reads a real cancellation as cancelled", async () => {
    const err = await refusedSend(() => ({ code: 4001, message: "User rejected the request." }));
    expect(isEmbeddedFrameRefusal(err)).toBe(false);
    expect(classifySwapFailure(err)).toBe("Cancelled.");
  });
});

// The same refusal at the switch before a send, where nothing is sent. With withWalletWords its words reach the app in
// every shape; on main a bare string or words under a cause lost them, and Swap and Bridge said their generic sentences.
describe("a refusal at the chain switch, through Circle's own adapter", () => {
  it.each([
    ["an Error with no code", () => new Error(TEXT)],
    ["a bare string", () => TEXT],
    ["its words in a nested cause", () => new Error("Request failed", { cause: new Error(TEXT) })],
  ])("is recognized from %s, and Swap and Bridge say to reload", async (_shape, refuse) => {
    const err = await refusedSwitch(refuse);
    expect(isEmbeddedFrameRefusal(err)).toBe(true);
    expect(classifySwapFailure(err)).toBe(EMBEDDED_FRAME_MESSAGE);
    expect(classifyBridgeFailure(err, "Check the explorer.")).toBe(EMBEDDED_FRAME_MESSAGE);
  });
});
