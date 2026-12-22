import { describe, expect, it } from "vitest";
import { isKitError, isRetryableError } from "@circle-fin/app-kit";
import { EMBEDDED_FRAME_MESSAGE } from "@/lib/wallet-frame";
import { refusedSend, refusedSwitch, stubNoNetwork } from "@/lib/__tests__/fixtures/kit-send";
import { FINISH_MAY_HAVE_GONE_OUT, FINISH_UNKNOWN, describeFinishFailure } from "../finish";
import { STEP_UNKNOWN, describeStepError, isSendOutcomeUnknown, mintMayHaveGoneOut, sendMayHaveGoneOut } from "../session";

// Bridge's step list (`describeStepError`) and Finish a transfer (`describeFinishFailure`), for what Circle's own adapter
// throws when the wallet refuses (lib/__tests__/fixtures/kit-send.ts). Nothing reaches the network.

const BASE = { label: "Base", gasSymbol: "ETH" };
const FRAME = "Request blocked: embedded frames are not allowed for this origin. For your security, 4rcos.com can't make this request from an embedded frame.";

describe("a send the wallet answered with an error, in Bridge's step list and in Finish", () => {
  stubNoNetwork();

  // adapter-viem-v2 1.20.7 makes these a FATAL RPC_ENDPOINT_ERROR (code 4001, the kit's own number): the wallet or node
  // may answer so after it broadcast the transaction. On main the step read "Rejected in your wallet." for a -32603.
  it.each([
    ["a -32603", () => ({ code: -32603, message: "Internal JSON-RPC error." })],
    ["a -32000", () => ({ code: -32000, message: "header not found" })],
  ])("says after %s that the transaction may have gone out, never that it was rejected or didn't go through", async (_code, refuse) => {
    const err = await refusedSend(refuse);
    expect(isKitError(err)).toBe(true);
    expect((err as { code?: unknown }).code).toBe(4001);
    expect(isSendOutcomeUnknown(err)).toBe(true);
    // No Retry button: a retry could send a second burn.
    expect(isRetryableError(err)).toBe(false);
    const step = describeStepError({ name: "burn", error: err }, BASE);
    expect(step).toBe(sendMayHaveGoneOut("Base"));
    expect(step).toMatch(/Check your wallet's activity or Base's explorer before you bridge again/);
    expect(step).toMatch(/Finish a transfer/);
    // A mint in the bridge's own step list: its transfer is already listed under Finish a transfer.
    const mint = describeStepError({ name: "mint", error: err }, BASE);
    expect(mint).toBe(mintMayHaveGoneOut("Base"));
    const finish = describeFinishFailure(err, BASE);
    expect(finish).toBe(FINISH_MAY_HAVE_GONE_OUT("Base"));
    for (const sentence of [step, mint, finish]) expect(sentence).not.toMatch(/Rejected|didn't go through|isn't lost/);
  });

  it("doesn't read the kit's own 4001 as a rejection: a send that failed with no code is a step that didn't finish", async () => {
    const err = await refusedSend(() => new Error("boom"));
    expect((err as { code?: unknown }).code).toBe(4001);
    expect(isSendOutcomeUnknown(err)).toBe(false);
    expect(describeStepError({ name: "burn", error: err }, BASE)).toBe(STEP_UNKNOWN);
    expect(describeFinishFailure(err, BASE)).toBe(FINISH_UNKNOWN("Base"));
  });

  it("still reads the wallet's own 4001 as a rejection", async () => {
    const err = await refusedSend(() => ({ code: 4001, message: "User rejected the request." }));
    expect(describeStepError({ name: "burn", error: err }, BASE)).toBe("Rejected in your wallet.");
    expect(describeFinishFailure(err, BASE)).toBe("Rejected in your wallet.");
  });
});

// The switch to Base Sepolia before the send, which the wallet refuses: nothing was sent.
describe("a refused chain switch, in Bridge's step list and in Finish", () => {
  stubNoNetwork();
  const SEPOLIA = { label: "Base Sepolia", gasSymbol: "ETH" };

  it.each([
    ["as a bare string", () => "User rejected the request."],
    ["with its words in a nested cause", () => new Error("Request failed", { cause: new Error("User rejected the request.") })],
    ["under code 4001", () => ({ code: 4001, message: "User rejected the request." })],
    ["with a failure", () => new Error("boom")],
  ])("says the wallet didn't switch when it refused %s", async (_shape, refuse) => {
    const err = await refusedSwitch(refuse);
    expect(describeStepError({ error: err }, SEPOLIA)).toBe("Your wallet didn't switch to Base Sepolia.");
    expect(describeFinishFailure(err, SEPOLIA)).toBe("Your wallet didn't switch to Base Sepolia.");
  });

  // On main a bare string or words under a cause lost the frame's words here, and the line read "didn't switch".
  it.each([
    ["a bare string", () => FRAME],
    ["its words in a nested cause", () => new Error("Request failed", { cause: new Error(FRAME) })],
  ])("says to reload when the wallet took the page for an embedded frame, in %s", async (_shape, refuse) => {
    const err = await refusedSwitch(refuse);
    expect(describeStepError({ error: err }, SEPOLIA)).toBe(EMBEDDED_FRAME_MESSAGE);
    expect(describeFinishFailure(err, SEPOLIA)).toBe(EMBEDDED_FRAME_MESSAGE);
  });
});
