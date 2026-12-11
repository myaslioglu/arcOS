import { describe, expect, it } from "vitest";
import { inspectChain } from "@arcos/chain";
import {
  BUDGET_OFF, BUDGET_SPENT, DEFAULT_EXPLORER_DAILY_BUDGET, NO_EXPLORER_KEY, REFUSAL_BYTES, budgetedFetch, chainReadsSpent, dailyBudget,
  explorerDailyBudget, explorerSkipReason, notInPlan,
} from "../explorer-budget";

const at = (iso: string) => Date.parse(iso);
const NOON = at("2026-12-11T12:00:00Z");
// The registry's entries, whose names the reasons give.
const ETHEREUM = inspectChain("mainnet", "ethereum")!;
const BASE = inspectChain("mainnet", "base")!;
const ARBITRUM = inspectChain("mainnet", "arbitrum")!;

// Blockscout's 402s (docs.blockscout.com/rate-limits.md, "Plan-restricted chains and endpoints"; the keyless one as the
// PRO API answered it on 2026-11-27).
const CHAIN_NOT_IN_PLAN = JSON.stringify({ message: "Featured chain 8453 requires one of the following plans: Builder, Business, Pro" });
const ENDPOINT_NOT_IN_PLAN = "Endpoint /api/v2/tokens/0x4ed4E862860beD51a9570b96d89aF5E1B0Efefed/holders requires one of the following plans: Builder";
const NO_KEY = JSON.stringify({ error: "Proceed with API key or make a X402 payment to continue" });

describe("explorerDailyBudget", () => {
  it("is 300 calls a day per instance unless INSPECT_EXPLORER_DAILY_BUDGET says otherwise", () => {
    expect(DEFAULT_EXPLORER_DAILY_BUDGET).toBe(300);
    expect(explorerDailyBudget(undefined)).toBe(300);
    expect(explorerDailyBudget(" 1200 ")).toBe(1200);
    expect(explorerDailyBudget("0")).toBe(0);
  });

  it("ignores what isn't a whole number from 0 to 1,000,000", () => {
    for (const raw of ["", "-1", "1.5", "1e3", "abc", "1000001", "12345678", "+5"]) expect(explorerDailyBudget(raw), raw).toBe(300);
  });
});

describe("dailyBudget", () => {
  it("counts calls against the limit, and never goes below nothing left", () => {
    let now = at("2026-11-27T10:00:00Z");
    const budget = dailyBudget(() => 3, () => now);
    expect(budget.remaining()).toBe(3);
    budget.spend();
    budget.spend();
    expect(budget.remaining()).toBe(1);
    budget.spend();
    budget.spend();
    expect(budget.remaining()).toBe(0);
    now = at("2026-11-27T23:59:59Z");
    expect(budget.remaining()).toBe(0);
  });

  it("reads a changed limit at once", () => {
    let limit = 10;
    const budget = dailyBudget(() => limit, () => NOON);
    for (let i = 0; i < 4; i++) budget.spend();
    expect(budget.remaining()).toBe(6);
    limit = 20;
    expect(budget.remaining()).toBe(16);
    expect(budget.limit()).toBe(20);
  });

  it("keeps each chain's refusal to itself, and the count apart from them", () => {
    const budget = dailyBudget(() => 5, () => NOON);
    budget.spend();
    budget.refuse(BASE.chainId, "plan");
    expect(budget.refused(BASE.chainId)).toBe("plan");
    expect(budget.refused(ETHEREUM.chainId)).toBeUndefined();
    expect(budget.remaining()).toBe(4);
  });

  it("keeps a plan's refusal over another 402's, whichever came back first", () => {
    const budget = dailyBudget(() => 5, () => NOON);
    budget.refuse(BASE.chainId, "quota");
    budget.refuse(BASE.chainId, "plan");
    budget.refuse(BASE.chainId, "quota");
    expect(budget.refused(BASE.chainId)).toBe("plan");
    budget.refuse(ARBITRUM.chainId, "quota");
    expect(budget.refused(ARBITRUM.chainId)).toBe("quota");
  });

  it("starts again at UTC midnight: the count, and every chain's refusal", () => {
    let now = at("2026-11-27T23:59:00Z");
    const budget = dailyBudget(() => 2, () => now);
    budget.spend();
    budget.spend();
    budget.refuse(BASE.chainId, "plan");
    budget.refuse(ARBITRUM.chainId, "quota");
    expect(budget.remaining()).toBe(0);
    now = at("2026-11-28T00:00:00Z");
    expect(budget.remaining()).toBe(2);
    expect(budget.refused(BASE.chainId)).toBeUndefined();
    expect(budget.refused(ARBITRUM.chainId)).toBeUndefined();
  });
});

describe("explorerSkipReason", () => {
  const budget = (limit: number, spent = 0) => {
    const b = dailyBudget(() => limit, () => NOON);
    for (let i = 0; i < spent; i++) b.spend();
    return b;
  };

  it("asks the explorer while there is a key, a call left today, and no refusal of the chain", () => {
    expect(explorerSkipReason(true, budget(5, 4), BASE)).toBeUndefined();
  });

  it("says why it doesn't: no key, a budget of 0 (switched off, nothing used up), or today's spent", () => {
    expect(explorerSkipReason(false, budget(5), BASE)).toBe(NO_EXPLORER_KEY);
    expect(explorerSkipReason(true, budget(0), BASE)).toBe(BUDGET_OFF);
    expect(explorerSkipReason(true, budget(5, 5), BASE)).toBe(BUDGET_SPENT);
    expect(explorerSkipReason(true, budget(5, 9), ETHEREUM)).toBe(BUDGET_SPENT);
  });

  it("names a chain the explorer refused today, by the registry's name, in the plan's words or the quota's", () => {
    const b = budget(5);
    b.refuse(BASE.chainId, "plan");
    b.refuse(ARBITRUM.chainId, "quota");
    expect(explorerSkipReason(true, b, BASE)).toBe("The explorer wasn't asked: the Blockscout plan this site uses doesn't include Base.");
    expect(explorerSkipReason(true, b, ARBITRUM)).toBe("The explorer wasn't asked: this server has used up today's explorer reads for Arbitrum One.");
    expect(explorerSkipReason(true, b, ETHEREUM)).toBeUndefined();
    // The refusal is the more exact reason, with the count spent or not. No key and a budget of 0 still come first.
    for (let i = 0; i < 5; i++) b.spend();
    expect(explorerSkipReason(true, b, BASE)).toBe(notInPlan("Base"));
    expect(explorerSkipReason(true, b, ETHEREUM)).toBe(BUDGET_SPENT);
    expect(explorerSkipReason(false, b, BASE)).toBe(NO_EXPLORER_KEY);
  });
});

describe("budgetedFetch", () => {
  const URL_OF = (chainId: number, n: number) => `https://api.blockscout.test/${chainId}/api/v2/tokens/0x${n.toString(16).padStart(40, "0")}`;
  /** A fetch that answers `status` with `body` every time, and keeps the URLs it was asked for. */
  const answering = (status: number, body: () => BodyInit | null = () => "{}") => {
    const urls: string[] = [];
    const fetchFn = (async (input: RequestInfo | URL) => {
      urls.push(String(input));
      return new Response(body(), { status });
    }) as typeof fetch;
    return Object.assign(fetchFn, { urls });
  };
  /** The reason a 402 with `body` leaves behind for Base. */
  const reasonAfter = async (body: () => BodyInit | null) => {
    const budget = dailyBudget(() => 5, () => NOON);
    const res = await budgetedFetch(budget, BASE.chainId, answering(402, body))(URL_OF(BASE.chainId, 1));
    expect(res.status).toBe(402);
    return explorerSkipReason(true, budget, BASE);
  };
  /** A body of `head`, then spaces in chunks of 1 KiB for as long as it is read, that says how much was pulled. */
  const endless = (head = "") => {
    const seen = { pulled: 0, cancelled: false };
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const bytes = new TextEncoder().encode(head);
        seen.pulled += bytes.byteLength;
        if (bytes.byteLength > 0) controller.enqueue(bytes);
      },
      pull(controller) {
        seen.pulled += 1024;
        controller.enqueue(new Uint8Array(1024).fill(0x20));
      },
      cancel() {
        seen.cancelled = true;
      },
    });
    return { stream, seen };
  };

  it("counts every request it sends", async () => {
    const budget = dailyBudget(() => 5, () => NOON);
    const fetchFn = budgetedFetch(budget, ETHEREUM.chainId, answering(200));
    await fetchFn(URL_OF(ETHEREUM.chainId, 1));
    await fetchFn(URL_OF(ETHEREUM.chainId, 2));
    expect(budget.remaining()).toBe(3);
    expect(budget.refused(ETHEREUM.chainId)).toBeUndefined();
  });

  it("takes a 402 as the explorer refusing the chain that answered it, and no other", async () => {
    // As on 2026-12-11: Ethereum read fine, then Base answered 402 on the free plan.
    const budget = dailyBudget(() => 10, () => NOON);
    const ethereum = answering(200);
    const base = answering(402, () => CHAIN_NOT_IN_PLAN);
    await budgetedFetch(budget, ETHEREUM.chainId, ethereum)(URL_OF(ETHEREUM.chainId, 1));
    const res = await budgetedFetch(budget, BASE.chainId, base)(URL_OF(BASE.chainId, 2));
    expect(res.status).toBe(402);
    expect(explorerSkipReason(true, budget, BASE)).toBe(notInPlan("Base"));
    // Ethereum is still asked, and every request still counts against the one budget, the 402 among them.
    expect(explorerSkipReason(true, budget, ETHEREUM)).toBeUndefined();
    await budgetedFetch(budget, ETHEREUM.chainId, ethereum)(URL_OF(ETHEREUM.chainId, 3));
    expect(ethereum.urls).toHaveLength(2);
    expect(budget.remaining()).toBe(7);
    // A request for Base still waiting for its turn when the 402 came back isn't sent, or counted.
    await expect(budgetedFetch(budget, BASE.chainId, base)(URL_OF(BASE.chainId, 4))).rejects.toThrow();
    expect(base.urls).toHaveLength(1);
    expect(budget.remaining()).toBe(7);
  });

  it("gives the plan's reason only when the 402 says the plan doesn't cover the request, in any case", async () => {
    expect(await reasonAfter(() => CHAIN_NOT_IN_PLAN)).toBe(notInPlan("Base"));
    expect(await reasonAfter(() => ENDPOINT_NOT_IN_PLAN)).toBe(notInPlan("Base"));
    expect(await reasonAfter(() => "FEATURED CHAIN 8453 REQUIRES ONE OF THE FOLLOWING PLANS: BUILDER")).toBe(notInPlan("Base"));
    // Any other 402 keeps the quota's words, for this chain.
    for (const body of [NO_KEY, "Payment Required", "{}", "", null, new Uint8Array([0xff, 0xfe, 0x00, 0x80])]) {
      expect(await reasonAfter(() => body), String(body)).toBe(chainReadsSpent("Base"));
    }
  });

  it("puts nothing of the body in the reason", async () => {
    const hostile = `<b>requires one of the following plans</b> https://api.blockscout.com/8453/api/v2?apikey=proapi_x <script>x()</script>`;
    expect(await reasonAfter(() => hostile)).toBe("The explorer wasn't asked: the Blockscout plan this site uses doesn't include Base.");
  });

  it("reads no more of a 402's body than its first 4 KiB, cancels the rest, and goes by what it read", async () => {
    expect(REFUSAL_BYTES).toBe(4096);
    const huge = endless("Featured chain 8453 requires one of the following plans: Builder");
    expect(await reasonAfter(() => huge.stream)).toBe(notInPlan("Base"));
    await Promise.resolve();
    expect(huge.seen.cancelled).toBe(true);
    expect(huge.seen.pulled).toBeLessThanOrEqual(REFUSAL_BYTES + 2048);
    // The words past the first 4 KiB are never read.
    expect(await reasonAfter(() => `${" ".repeat(REFUSAL_BYTES)}requires one of the following plans`)).toBe(chainReadsSpent("Base"));
  });

  it("goes by what arrived of a body cut off, and refuses the chain even when the body can't be read", async () => {
    const cutOff = (head: string) =>
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(head));
        },
        pull(controller) {
          controller.error(new Error("connection reset"));
        },
      });
    expect(await reasonAfter(() => cutOff("Featured chain 8453 requires one of the following plans: Builder"))).toBe(notInPlan("Base"));
    expect(await reasonAfter(() => cutOff("Featured chain 8453 requi"))).toBe(chainReadsSpent("Base"));
    // A body that can't be read at all still refuses the chain, in the quota's words.
    const budget = dailyBudget(() => 5, () => NOON);
    const readAlready = new Response(CHAIN_NOT_IN_PLAN, { status: 402 });
    await readAlready.text();
    await budgetedFetch(budget, BASE.chainId, (async () => readAlready) as typeof fetch)(URL_OF(BASE.chainId, 1));
    expect(explorerSkipReason(true, budget, BASE)).toBe(chainReadsSpent("Base"));
  });

  it("asks a refused chain again the next UTC day, with the count started again", async () => {
    let now = at("2026-12-11T23:59:30Z");
    const budget = dailyBudget(() => 3, () => now);
    await budgetedFetch(budget, BASE.chainId, answering(402, () => CHAIN_NOT_IN_PLAN))(URL_OF(BASE.chainId, 1));
    await budgetedFetch(budget, ETHEREUM.chainId, answering(200))(URL_OF(ETHEREUM.chainId, 2));
    expect(budget.remaining()).toBe(1);
    expect(explorerSkipReason(true, budget, BASE)).toBe(notInPlan("Base"));
    now = at("2026-12-12T00:00:00Z");
    expect(budget.remaining()).toBe(3);
    expect(explorerSkipReason(true, budget, BASE)).toBeUndefined();
    const base = answering(200);
    await budgetedFetch(budget, BASE.chainId, base)(URL_OF(BASE.chainId, 3));
    expect(base.urls).toHaveLength(1);
    expect(budget.remaining()).toBe(2);
  });

  it("refuses a chain on a 402 only, never on another error", async () => {
    for (const status of [200, 400, 401, 403, 404, 429, 500, 502, 503]) {
      const budget = dailyBudget(() => 5, () => NOON);
      await budgetedFetch(budget, BASE.chainId, answering(status, () => CHAIN_NOT_IN_PLAN))(URL_OF(BASE.chainId, 1));
      expect(budget.refused(BASE.chainId), String(status)).toBeUndefined();
    }
  });

  it("starts the day again when refused() is the first thing asked after midnight", async () => {
    let now = at("2026-12-11T23:59:30Z");
    const budget = dailyBudget(() => 3, () => now);
    await budgetedFetch(budget, BASE.chainId, answering(402, () => CHAIN_NOT_IN_PLAN))(URL_OF(BASE.chainId, 1));
    now = at("2026-12-12T00:00:01Z");
    // As budgetedFetch and explorerSkipReason ask it: refused() first, before anything else.
    expect(budget.refused(BASE.chainId)).toBeUndefined();
    expect(budget.remaining()).toBe(3);
  });

  it("drops a 402 that comes back after midnight for a request sent before it", async () => {
    let now = at("2026-12-11T23:59:58Z");
    const budget = dailyBudget(() => 5, () => now);
    const lateQuota = (async () => {
      now = at("2026-12-12T00:00:01Z");
      return new Response("Payment Required", { status: 402 });
    }) as typeof fetch;
    const res = await budgetedFetch(budget, ETHEREUM.chainId, lateQuota)(URL_OF(ETHEREUM.chainId, 1));
    expect(res.status).toBe(402);
    // The quota it spoke of was yesterday's: Ethereum is asked again today.
    expect(budget.refused(ETHEREUM.chainId)).toBeUndefined();
    expect(explorerSkipReason(true, budget, ETHEREUM)).toBeUndefined();
  });

  it("words why the explorer wasn't asked, in plain sentences", () => {
    expect(BUDGET_SPENT).toBe("The explorer wasn't asked: this server has used up today's explorer reads for chains other than Arc.");
    expect(BUDGET_OFF).toBe("The explorer wasn't asked: this server's explorer reads for chains other than Arc are switched off.");
    expect(NO_EXPLORER_KEY).toBe("The explorer wasn't asked: this server has no key for it.");
    expect(notInPlan("Base")).toBe("The explorer wasn't asked: the Blockscout plan this site uses doesn't include Base.");
    expect(chainReadsSpent("OP Mainnet")).toBe("The explorer wasn't asked: this server has used up today's explorer reads for OP Mainnet.");
  });
});
