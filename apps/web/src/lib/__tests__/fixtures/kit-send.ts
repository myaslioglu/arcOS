import { afterEach, beforeEach, vi } from "vitest";
import type { EIP1193Provider } from "viem";
import { resolveChainIdentifier } from "@circle-fin/adapter-viem-v2";
import { adapterForProvider } from "../../appkit";

// Circle's own adapter, built the way lib/appkit.ts builds it for Swap and Bridge (`adapterForProvider`), driven by a
// provider that answers what a send needs and refuses either the send itself or the chain switch before it. The send is
// a plain value transfer: it takes the same execute path to the wallet as Swap's and Bridge's contract calls, and makes
// no network request (a contract call reads the chain first). A test that uses it calls `stubNoNetwork()`, so a request
// would fail it loudly.

const ACCOUNT = "0x00000000000000000000000000000000000000a1";
const TO = "0x00000000000000000000000000000000000000f1";

/** Makes every `fetch` fail in the suite that calls it (a test file, or a `describe` block), and restores it after each
 * test. */
export function stubNoNetwork(): void {
  beforeEach(() => {
    vi.stubGlobal("fetch", () => Promise.reject(new Error("this test makes no network request")));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });
}

type PrepareParams = Parameters<Awaited<ReturnType<typeof adapterForProvider>>["prepare"]>[0];

type ChainName = Parameters<typeof resolveChainIdentifier>[0];
const chainIdOf = (name: ChainName) => (resolveChainIdentifier(name) as unknown as { chainId: number }).chainId;
const hex = (n: number) => `0x${n.toString(16)}`;

/**
 * A send of 1 wei to `TO` on `sendOn`, from a wallet on `walletOn` that answers `refused` methods with `refuse()`, and
 * the error the adapter throws for it. It fails the test if no refused method reached the wallet, so a control can't
 * pass on an error thrown earlier (a validation failure, say).
 */
async function refusedAt(refused: readonly string[], sendOn: ChainName, walletOn: ChainName, refuse: () => unknown): Promise<unknown> {
  const chain = resolveChainIdentifier(sendOn);
  let reachedWallet = false;
  const provider = {
    request: async ({ method }: { method: string }) => {
      if (refused.includes(method)) {
        reachedWallet = true;
        throw refuse();
      }
      if (method === "eth_accounts" || method === "eth_requestAccounts") return [ACCOUNT];
      if (method === "eth_chainId") return hex(chainIdOf(walletOn));
      throw new Error(`unexpected ${method}`);
    },
    on() {},
    removeListener() {},
  };
  const adapter = await adapterForProvider(provider as unknown as EIP1193Provider);
  let failure: unknown = undefined;
  try {
    const prepared = await adapter.prepare({ address: TO, value: 1n } as unknown as PrepareParams, { chain });
    await prepared.execute();
  } catch (err) {
    failure = err;
  }
  if (!reachedWallet) throw new Error(`no ${refused.join(" or ")} reached the wallet`);
  if (failure === undefined) throw new Error("the send was expected to fail");
  return failure;
}

/**
 * The error the adapter throws when the wallet answers the send with `refuse()`. viem sends a transaction again with
 * `wallet_sendTransaction` after a -32000, and this wallet answers that the same way.
 */
export function refusedSend(refuse: () => unknown): Promise<unknown> {
  return refusedAt(["eth_sendTransaction", "wallet_sendTransaction"], "Arc_Testnet", "Arc_Testnet", refuse);
}

/**
 * The error the adapter throws when the wallet, on Arc Testnet, answers the switch to Base Sepolia before the send with
 * `refuse()`. The adapter asks a wallet to switch only in a browser (adapter-viem-v2's `switchToChain` checks for
 * `window`), so a stand-in `window` is there for the send, and gone after it.
 */
export async function refusedSwitch(refuse: () => unknown): Promise<unknown> {
  const scope = globalThis as { window?: unknown };
  const had = "window" in scope;
  const previous = scope.window;
  scope.window = {};
  try {
    return await refusedAt(["wallet_switchEthereumChain"], "Base_Sepolia", "Arc_Testnet", refuse);
  } finally {
    if (had) scope.window = previous;
    else delete scope.window;
  }
}
