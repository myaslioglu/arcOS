import type { InspectChain } from "@arcos/chain";

/**
 * A daily soft budget of explorer calls for the Inspector on chains other than Arc, kept per server instance (in memory,
 * one per process: see inspect-server.ts). The server reads Blockscout's PRO API with one key for every chain, and the
 * plan's quota is shared with the indexer and with Revoke (docs/OPERATIONS.md, "The indexer"): on 2026-10-02 the
 * indexer alone spent all of it, and every Revoke lookup on the site failed until the UTC day ended. So inspections off
 * Arc get a share of their own, and past it they are read without the explorer: the explorer-based checks (source
 * verification, holder concentration) say so and read unknown, and everything else runs as usual.
 *
 * Soft: whether there is budget left is asked when an inspection starts, and every request it then sends is counted.
 * Inspections already running can take the count past the budget by what they still send (at most the 4 that run at
 * once off Arc, about 6 requests each). Pure: no "server-only", so its timing can be unit-tested.
 *
 * A 402 is the explorer refusing one chain, not the count running out: it switches the explorer off for the chain that
 * answered it, until the UTC day ends, and the other chains keep reading while the shared count lasts. Blockscout's free
 * plan covers every chain but Base: with a key on it, Base's requests answer 402 (seen on 2026-12-11).
 */

/**
 * The default: 300 explorer calls per instance per UTC day, 50 to 75 inspections off Arc (each sends 4 to 6). App
 * Hosting runs at most 2 instances (apps/web/apphosting.yaml), so 600 a day at most: under a third of the 2,000 the
 * plan's 5,000 leaves the site after the indexer's 3,000, for Revoke and for Arc's own server-built pages.
 */
export const DEFAULT_EXPLORER_DAILY_BUDGET = 300;

/**
 * The budget from `INSPECT_EXPLORER_DAILY_BUDGET` (a plain, non-secret runtime setting), or the default: a whole number
 * from 0 to 1,000,000, as the indexer reads its own. 0 means never ask the explorer off Arc. Anything else is ignored.
 */
export function explorerDailyBudget(raw: string | undefined = process.env.INSPECT_EXPLORER_DAILY_BUDGET): number {
  const text = raw?.trim();
  const value = text && /^\d{1,7}$/.test(text) ? Number(text) : NaN;
  return Number.isSafeInteger(value) && value <= 1_000_000 ? value : DEFAULT_EXPLORER_DAILY_BUDGET;
}

/**
 * Why the explorer answered a chain 402. `plan`: the plan the key is on doesn't cover that chain, or an endpoint read
 * there (Blockscout's "Featured chain <chain_id> requires one of the following plans: ..." or "Endpoint <path> requires
 * one of the following plans: ..."). `quota`: any other 402, read as the plan's quota or its payment being gone.
 */
export type Refusal = "plan" | "quota";

export type DailyBudget = {
  /** Today's limit, as the setting reads now: 0 means the explorer is never asked. */
  limit(): number;
  /** Calls left today (UTC), every chain's counted together, never below 0. */
  remaining(): number;
  /** Counts one call. */
  spend(): void;
  /** Today's UTC date (YYYY-MM-DD): the day a request sent now is counted on. */
  day(): string;
  /**
   * Switches the explorer off for `chainId` until the UTC day ends: it answered that chain 402. A plan's refusal stands
   * over any other, whichever of the two came back first, since a spent quota doesn't change what the plan covers. A
   * refusal of a request sent on an earlier UTC day (`sentOn`) is dropped: Blockscout's daily counters start again at
   * midnight too, so a 402 that comes back just after it says nothing about the new day.
   */
  refuse(chainId: number, refusal: Refusal, sentOn?: string): void;
  /** Why the explorer refused `chainId` today, or undefined when it hasn't. */
  refused(chainId: number): Refusal | undefined;
};

const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/**
 * A budget of `limit()` calls a UTC day, read each time it is asked, so a changed setting counts from the next call,
 * and the chains the explorer refused today. Both start again when the UTC day does. `now` looks `Date.now` up on each
 * call, so a test's clock reaches the budget a server process made when it started.
 */
export function dailyBudget(limit: () => number = () => explorerDailyBudget(), now: () => number = () => Date.now()): DailyBudget {
  let day = utcDay(now());
  let spent = 0;
  const refusals = new Map<number, Refusal>();
  const today = () => {
    const d = utcDay(now());
    if (d !== day) {
      day = d;
      spent = 0;
      refusals.clear();
    }
  };
  return {
    limit: () => limit(),
    remaining: () => {
      today();
      return Math.max(0, limit() - spent);
    },
    spend: () => {
      today();
      spent++;
    },
    day: () => {
      today();
      return day;
    },
    refuse: (chainId, refusal, sentOn) => {
      today();
      if (sentOn !== undefined && sentOn !== day) return;
      if (refusal === "plan" || !refusals.has(chainId)) refusals.set(chainId, refusal);
    },
    refused: (chainId) => {
      today();
      return refusals.get(chainId);
    },
  };
}

/** The most of a 402's body that is read. Blockscout's refusals are a line of text, the wording well inside this. */
export const REFUSAL_BYTES = 4_096;

/** Blockscout's words for a plan that doesn't cover what was asked, a chain or an endpoint. */
const PLAN_REFUSAL = /requires one of the following plans/i;

/**
 * Why a 402 refused: `plan` when the first `REFUSAL_BYTES` of its body hold Blockscout's words for a plan that doesn't
 * cover the request, else `quota`. No more than that is read, and the rest is cancelled, so a huge body costs nothing
 * more; a body that stalls ends with the request's own signal (8 s at most, or the inspection's deadline first:
 * explorer-fetch.ts in @arcos/inspector), and one cut off is judged by what arrived of it. Nothing of the body is kept,
 * logged or put into a report: only `plan` or `quota` leaves this function.
 */
async function refusalOf(res: Response): Promise<Refusal> {
  const decoder = new TextDecoder();
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let text = "";
  let read = 0;
  try {
    reader = res.body?.getReader();
    while (reader && read < REFUSAL_BYTES) {
      const { done, value } = await reader.read();
      if (done) break;
      const part = value.subarray(0, REFUSAL_BYTES - read);
      read += part.byteLength;
      text += decoder.decode(part, { stream: true });
    }
  } catch {
    // Cut off, or not readable at all: what arrived is all there is to go on.
  } finally {
    void reader?.cancel().catch(() => undefined);
  }
  return PLAN_REFUSAL.test(text) ? "plan" : "quota";
}

/**
 * A fetch for `chainId`'s explorer reads that counts each request it sends against `budget`, and takes a 402 as the
 * explorer refusing that chain, and that chain alone, until the UTC day ends (`refuse`). Why it refused is read from the
 * start of the 402's body (`refusalOf`); the response comes back with its status, its body spent. Once the chain is
 * refused, a request for it that was still waiting for its turn isn't sent or counted: it rejects, as an outage does.
 *
 * If every chain's quota really is gone, each chain finds that out for itself: it spends at most one more request on its
 * own 402 (besides any of its requests already on their way when that 402 came back), and sends none after it until the
 * UTC day ends.
 */
export function budgetedFetch(budget: DailyBudget, chainId: number, fetchFn: typeof fetch = fetch): typeof fetch {
  return async (input, init) => {
    if (budget.refused(chainId)) throw new Error("The explorer refused this chain earlier today.");
    const sentOn = budget.day();
    budget.spend();
    const res = await fetchFn(input, init);
    if (res.status === 402) budget.refuse(chainId, await refusalOf(res), sentOn);
    return res;
  };
}

/** What the explorer-based findings say when the budget left the explorer out of an inspection: today's is spent... */
export const BUDGET_SPENT = "The explorer wasn't asked: this server has used up today's explorer reads for chains other than Arc.";

/** ...or it is 0 (`INSPECT_EXPLORER_DAILY_BUDGET`), which switches those reads off rather than using them up. */
export const BUDGET_OFF = "The explorer wasn't asked: this server's explorer reads for chains other than Arc are switched off.";

/** ...and when the server has no key for the explorer's PRO API (a dev server, CI), which is the only way it reads these chains. */
export const NO_EXPLORER_KEY = "The explorer wasn't asked: this server has no key for it.";

/** ...or the explorer answered `chain` (the registry's name) 402 in a plan's words today: Base, on the free plan. */
export const notInPlan = (chain: string): string => `The explorer wasn't asked: the Blockscout plan this site uses doesn't include ${chain}.`;

/** ...or it answered `chain` any other 402 today, the plan's quota or its payment gone. */
export const chainReadsSpent = (chain: string): string => `The explorer wasn't asked: this server has used up today's explorer reads for ${chain}.`;

/**
 * Why an inspection of `chain`, off Arc, leaves the explorer out, as its findings say it, or undefined when it asks the
 * explorer: the server has no PRO key (`hasKey` false), the budget is 0, the explorer refused this chain today (a 402),
 * or today's budget is spent. A refusal comes before the spent budget: it is the more exact reason, and it holds
 * whatever the budget.
 */
export function explorerSkipReason(hasKey: boolean, budget: DailyBudget, chain: Pick<InspectChain, "chainId" | "name">): string | undefined {
  if (!hasKey) return NO_EXPLORER_KEY;
  if (budget.limit() === 0) return BUDGET_OFF;
  const refusal = budget.refused(chain.chainId);
  if (refusal) return refusal === "plan" ? notInPlan(chain.name) : chainReadsSpent(chain.name);
  return budget.remaining() <= 0 ? BUDGET_SPENT : undefined;
}
