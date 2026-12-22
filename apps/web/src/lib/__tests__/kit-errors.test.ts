import { describe, expect, it } from "vitest";
import { InputError, KitError, RateLimitError, RpcError } from "@circle-fin/app-kit";
import { classifyBridgeFailure, sendMayHaveGoneOut } from "@/apps/bridge/session";
import { classifySwapFailure } from "@/apps/swap/session";
import { GENERIC_TRANSACTION_ERROR } from "../contract-error";
import { isKitCancellation, walletWords, withWalletWords } from "../kit-errors";
import { refusedSend, refusedSwitch, stubNoNetwork } from "./fixtures/kit-send";

const SWAP_UNKNOWN = "The swap didn't finish. It may still have gone through, so check your wallet's activity before trying again.";
const NOTE = "Check the explorer.";

// The kit's RPC endpoint error, as its adapter builds it: code 4001, the wrapped error under cause.trace.rawError.
const rpcEndpointError = (rawError: unknown) =>
  new KitError({
    ...RpcError.ENDPOINT_ERROR,
    recoverability: "RETRYABLE",
    message: "RPC endpoint error on Arc Testnet",
    cause: { trace: { rawError } },
  });

describe("isKitCancellation", () => {
  it("doesn't read the kit's RPC endpoint error as a cancellation for its code 4001 alone", () => {
    expect(rpcEndpointError(new Error("boom")).code).toBe(4001);
    expect(isKitCancellation(rpcEndpointError(new Error("boom")))).toBe(false);
    expect(isKitCancellation(rpcEndpointError(undefined))).toBe(false);
  });

  it("reads it as a cancellation when the error it wraps is one", () => {
    expect(isKitCancellation(rpcEndpointError(new Error("User rejected the request.")))).toBe(true);
    expect(isKitCancellation(rpcEndpointError({ code: 4001, message: "User rejected the request." }))).toBe(true);
  });

  it("keeps the kit's own answer for everything else", () => {
    const permitDeclined = new KitError({ ...InputError.USER_CANCELLED, recoverability: "FATAL", message: "User cancelled permit signature request" });
    expect(isKitCancellation(permitDeclined)).toBe(true);
    const busy = new KitError({ ...RateLimitError.RATE_LIMIT_EXCEEDED, recoverability: "RETRYABLE", message: "Rate limit exceeded, please retry later" });
    expect(isKitCancellation(busy)).toBe(false);
    expect(isKitCancellation({ code: 4001, message: "User rejected the request." })).toBe(true);
    expect(isKitCancellation(new Error("User denied transaction signature"))).toBe(true);
    expect(isKitCancellation(new Error("boom"))).toBe(false);
    expect(isKitCancellation(null)).toBe(false);
  });

  it("looks through a nested RPC endpoint error, whose own 4001 says nothing either", () => {
    expect(isKitCancellation(rpcEndpointError(rpcEndpointError(new Error("boom"))))).toBe(false);
    expect(isKitCancellation(rpcEndpointError(rpcEndpointError(new Error("User rejected the request."))))).toBe(true);
  });

  it("answers no, never throws, for an error whose properties throw when read", () => {
    const hostile = new Proxy({}, { get: () => { throw new Error("no reading this"); } });
    expect(isKitCancellation(hostile)).toBe(false);
    expect(isKitCancellation(rpcEndpointError(hostile))).toBe(false);
  });

  it("answers no, never throws, for an error that loops", () => {
    const looped: Record<string, unknown> = { message: "boom" };
    looped.self = looped;
    expect(isKitCancellation(looped)).toBe(false);
    expect(isKitCancellation(rpcEndpointError(looped))).toBe(false);
    const chain: { message: string; cause?: unknown } = { message: "boom" };
    chain.cause = chain;
    expect(isKitCancellation(rpcEndpointError(chain))).toBe(false);
  });
});

// Circle's real adapter (fixtures/kit-send.ts); it makes no network request.
describe("a failed send through Circle's own adapter", () => {
  stubNoNetwork();

  it.each([
    ["a node error", () => new Error("boom")],
    ["a failed fetch", () => new Error("fetch failed")],
  ])("is no cancellation after %s: Swap hedges and Bridge says it didn't go through", async (_cause, refuse) => {
    const err = await refusedSend(refuse);
    expect(isKitCancellation(err)).toBe(false);
    expect(classifySwapFailure(err)).toBe(SWAP_UNKNOWN);
    expect(classifyBridgeFailure(err, NOTE)).toBe(`${GENERIC_TRANSACTION_ERROR} ${NOTE}`);
  });

  it.each([
    ["with no code", () => new Error("User rejected the request.")],
    ["as a bare string", () => "User rejected the request."],
    ["with its words in a nested cause", () => new Error("Request failed", { cause: new Error("User rejected the request.") })],
    ["under code 4001", () => ({ code: 4001, message: "User rejected the request." })],
  ])("is a cancellation when the wallet refused %s", async (_shape, refuse) => {
    const err = await refusedSend(refuse);
    expect(isKitCancellation(err)).toBe(true);
    expect(classifySwapFailure(err)).toBe("Cancelled.");
    expect(classifyBridgeFailure(err, NOTE)).toBe("Cancelled.");
  });

  // adapter-viem-v2 1.20.7 makes these a FATAL RPC_ENDPOINT_ERROR: the wallet or node may answer so after it broadcast.
  it.each([
    ["a -32603", () => ({ code: -32603, message: "Internal JSON-RPC error." })],
    ["a -32000", () => ({ code: -32000, message: "header not found" })],
  ])("is no cancellation after %s at the send, which may have gone out: Swap and Bridge say so", async (_code, refuse) => {
    const err = await refusedSend(refuse);
    expect(isKitCancellation(err)).toBe(false);
    expect(classifySwapFailure(err)).toBe(SWAP_UNKNOWN);
    expect(classifyBridgeFailure(err, NOTE, { label: "Arc Testnet", gasSymbol: "USDC" })).toBe(sendMayHaveGoneOut("Arc Testnet"));
  });
});

// The switch to another chain before a send. Nothing is sent there, so the wallet's words decide: a refusal reads as
// "Cancelled." however the wallet words it. On main (no withWalletWords) a bare string or words under a cause read as
// Swap's "may still have gone through" and Bridge's generic sentence here.
describe("a refused chain switch through Circle's own adapter", () => {
  stubNoNetwork();

  it.each([
    ["as a bare string", () => "User rejected the request."],
    ["with its words in a nested cause", () => new Error("Request failed", { cause: new Error("User rejected the request.") })],
    ["under code 4001", () => ({ code: 4001, message: "User rejected the request." })],
  ])("is a cancellation when the wallet refused %s", async (_shape, refuse) => {
    const err = await refusedSwitch(refuse);
    expect(isKitCancellation(err)).toBe(true);
    expect(classifySwapFailure(err)).toBe("Cancelled.");
    expect(classifyBridgeFailure(err, NOTE)).toBe("Cancelled.");
  });

  it.each([
    ["a failure", () => new Error("boom")],
    ["an unknown chain", () => ({ code: 4902, message: "Unrecognized chain ID" })],
  ])("is no cancellation after %s: Swap hedges and Bridge says it didn't go through", async (_cause, refuse) => {
    const err = await refusedSwitch(refuse);
    expect(isKitCancellation(err)).toBe(false);
    expect(classifySwapFailure(err)).toBe(SWAP_UNKNOWN);
    expect(classifyBridgeFailure(err, NOTE)).toBe(`${GENERIC_TRANSACTION_ERROR} ${NOTE}`);
  });
});

describe("walletWords", () => {
  it("turns a bare string into an Error with those words", () => {
    const err = walletWords("User rejected the request.");
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe("User rejected the request.");
  });

  it("folds words under the cause into the message, keeping the original as the cause", () => {
    const original = new Error("Request failed", { cause: new Error("User rejected the request.") });
    const err = walletWords(original) as Error;
    expect(err.message).toBe("Request failed: User rejected the request.");
    expect(err.cause).toBe(original);
    expect((walletWords(new Error("", { cause: "blocked" })) as Error).message).toBe("blocked");
  });

  it("leaves alone an error with a code, a viem error, one with nothing to add, and anything that isn't an error", () => {
    const coded = { code: 4001, message: "User rejected the request.", cause: new Error("more words") };
    expect(walletWords(coded)).toBe(coded);
    const codedError = Object.assign(new Error("Request failed", { cause: new Error("nested") }), { code: -32603 });
    expect(walletWords(codedError)).toBe(codedError);
    const plain = new Error("boom");
    expect(walletWords(plain)).toBe(plain);
    const repeated = new Error("Request failed: boom", { cause: new Error("boom") });
    expect(walletWords(repeated)).toBe(repeated);
    const silent = {};
    expect(walletWords(silent)).toBe(silent);
    const viemError = Object.assign(new Error("HTTP request failed.", { cause: new Error("fetch failed") }), { shortMessage: "HTTP request failed." });
    expect(walletWords(viemError)).toBe(viemError);
    for (const value of [undefined, null, 42]) expect(walletWords(value)).toBe(value);
  });

  // viem reads an abort by its name, and neither wraps nor retries it: a rebuilt Error would lose that.
  it("leaves an AbortError as it is, even with words under its cause", () => {
    const abort = Object.assign(new Error("The operation was aborted.", { cause: new Error("closed") }), { name: "AbortError" });
    expect(walletWords(abort)).toBe(abort);
    const domAbort = new DOMException("The operation was aborted.", "AbortError");
    expect(walletWords(domAbort)).toBe(domAbort);
  });

  it("stops on a cause chain that loops, and never throws on a hostile error", () => {
    const looped: { message: string; cause?: unknown } = { message: "Request failed" };
    looped.cause = { message: "User rejected the request.", cause: looped };
    expect((walletWords(looped) as Error).message).toBe("Request failed: User rejected the request.");
    const hostile = new Proxy({}, { has: () => { throw new Error("no"); }, get: () => { throw new Error("no"); } });
    expect(walletWords(hostile)).toBe(hostile);
  });
});

describe("withWalletWords", () => {
  it("passes requests and answers through, on the provider itself", async () => {
    const calls: unknown[][] = [];
    const provider = {
      tag: "wallet",
      request(this: { tag: string }, ...args: unknown[]) {
        calls.push([this.tag, ...args]);
        return Promise.resolve("0x1");
      },
      on(this: { tag: string }) {
        return this.tag;
      },
    };
    const wrapped = withWalletWords(provider);
    await expect(wrapped.request({ method: "eth_chainId" }, { retryCount: 0 })).resolves.toBe("0x1");
    expect(calls).toEqual([["wallet", { method: "eth_chainId" }, { retryCount: 0 }]]);
    expect(wrapped.on()).toBe("wallet");
    expect(wrapped.tag).toBe("wallet");
  });

  it("re-throws a refusal through walletWords", async () => {
    const coded = { code: 4001, message: "User rejected the request." };
    const provider = { request: async ({ method }: { method: string }) => { throw method === "a" ? "User rejected the request." : coded; } };
    const wrapped = withWalletWords(provider);
    await expect(wrapped.request({ method: "a" })).rejects.toThrow(new Error("User rejected the request."));
    await expect(wrapped.request({ method: "b" })).rejects.toBe(coded);
  });
});
