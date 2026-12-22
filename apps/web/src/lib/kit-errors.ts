import { isUserCancellationError } from "@circle-fin/app-kit";

/**
 * Circle's `isUserCancellationError` reads an error as the visitor cancelling when its text holds a phrase such as
 * "user rejected" or "cancelled", or when its own code is 4001 (EIP-1193's "user rejected"). The kit numbers its own
 * errors too, and its RPC endpoint error (`RPC_ENDPOINT_ERROR`) is also 4001. Its adapter files a failed send there by
 * the failure's text, a send the wallet refused with no code included, so a node or network failure read as
 * "Cancelled.".
 *
 * For that error the question goes to what it wraps, `cause.trace.rawError`, and on down that error's own `cause`
 * chain. Since App Kit 1.23.1 (adapter-viem-v2 1.20.4) `rawError` is a compact `{ name, message, code? }` of viem's
 * error, whose message holds the wallet's own words (`withWalletWords` below keeps a bare-string rejection's words and
 * nested ones there). A wallet that rejected in words the kit knows still reads as cancelled; a failure doesn't, and
 * neither does a rejection in words outside the kit's list, which gets the "may still have gone through" reading
 * instead: the safe side. Every other error keeps the kit's own answer.
 */
export function isKitCancellation(err: unknown): boolean {
  try {
    if (!isKitRpcEndpointError(err)) return askKit(err);
    const seen = new Set<unknown>();
    let current: unknown = rawErrorOf(err);
    while (current !== null && current !== undefined && !seen.has(current)) {
      seen.add(current);
      // A nested RPC endpoint error's own 4001 says nothing either: look at what it wraps.
      if (isKitRpcEndpointError(current)) {
        current = rawErrorOf(current);
        continue;
      }
      if (askKit(current)) return true;
      if (typeof current !== "object") return false;
      current = (current as { cause?: unknown }).cause;
    }
    return false;
  } catch {
    // Reading a property can throw too (a getter on a hostile object); that reads as no, like `askKit` below.
    return false;
  }
}

function rawErrorOf(err: unknown): unknown {
  return (err as { cause?: { trace?: { rawError?: unknown } } }).cause?.trace?.rawError;
}

function isKitRpcEndpointError(err: unknown): boolean {
  return typeof err === "object" && err !== null && (err as { name?: unknown }).name === "RPC_ENDPOINT_ERROR";
}

/** The kit's own check. It reads an object that isn't an `Error` as JSON, and a getter that throws while it reads is
 * an error of its own: that reads as no, since Swap and Bridge call this from their catch blocks and must still report
 * the failure. */
function askKit(err: unknown): boolean {
  try {
    return isUserCancellationError(err);
  } catch {
    return false;
  }
}

/** The one method of an EIP-1193 provider this module wraps. */
type RequestProvider = { request: (...args: never[]) => Promise<unknown> };

/**
 * The wallet's provider as App Kit's adapter gets it (lib/appkit.ts): every request passed through, and a refusal
 * re-thrown through `walletWords`. Everything else on the provider is the provider's own, called on the provider.
 *
 * Since App Kit 1.23.1 (adapter-viem-v2 1.20.4) the kit no longer keeps the error a wallet threw. It keeps a compact
 * `{ name, message, code? }` of viem's error, and viem copies the wallet's words into that message only from an error's
 * own `message`. A wallet that refuses with a bare string, or with its words under the error's `cause`, left them in
 * the error the kit kept before and leaves nothing now, yet those words pick "Cancelled." (`isKitCancellation`) and the
 * embedded-frame sentence (lib/wallet-frame.ts) over the "may still have gone through" one.
 */
export function withWalletWords<P extends RequestProvider>(provider: P): P {
  const request = async (...args: unknown[]): Promise<unknown> => {
    try {
      return await Reflect.apply(provider.request, provider, args);
    } catch (err) {
      throw walletWords(err);
    }
  };
  return new Proxy(provider, {
    get(target, key) {
      if (key === "request") return request;
      const value: unknown = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/**
 * A wallet's refusal as the adapter should see it. A bare string becomes an `Error` with that message. An error with no
 * `code` whose `cause` chain holds words its own message doesn't becomes an `Error` whose message holds them all, joined
 * by ": ", with the original as its `cause`. Anything else is returned as it is: every error with a `code` (EIP-1193's
 * numbered errors, which viem and the kit read by their code), a viem error (one with a `shortMessage`), which viem
 * passes on as it is, and an `AbortError`, which viem reads by its name and doesn't retry. Never throws: an error whose
 * properties can't be read is returned as it is.
 */
export function walletWords(err: unknown): unknown {
  try {
    if (typeof err === "string") return new Error(err);
    if (typeof err !== "object" || err === null || "code" in err) return err;
    if (typeof (err as { shortMessage?: unknown }).shortMessage === "string") return err;
    if ((err as { name?: unknown }).name === "AbortError") return err;
    const words: string[] = [];
    const seen = new Set<unknown>();
    let current: unknown = err;
    while (current !== null && current !== undefined && !seen.has(current) && seen.size < 8) {
      seen.add(current);
      const text = typeof current === "string" ? current : (current as { message?: unknown }).message;
      if (typeof text === "string" && text.trim() !== "" && !words.some((w) => w.includes(text))) words.push(text);
      if (typeof current !== "object") break;
      current = (current as { cause?: unknown }).cause;
    }
    const own = (err as { message?: unknown }).message;
    if (words.length === 0 || (words.length === 1 && words[0] === own)) return err;
    return new Error(words.join(": "), { cause: err });
  } catch {
    return err;
  }
}
