import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtraPool, InspectInput, Report, V4PositionIndex } from "@arcos/inspector";

// A marker module that throws outside a server build.
vi.mock("server-only", () => ({}));

// The index's answer, and the engine itself: these tests only check what cachedInspection hands the engine. The
// explorer's fetch is the real one, watched for the queue each inspection waits in.
const { indexedExtrasFor, inspect, explorerFetch } = vi.hoisted(() => ({
  indexedExtrasFor: vi.fn<(token: string) => Promise<{ extraPools: ExtraPool[]; v4Positions?: V4PositionIndex }>>(),
  inspect: vi.fn<(input: InspectInput) => Promise<Report>>(),
  explorerFetch: vi.fn<(turn: () => Promise<void>, inspection: AbortSignal, fetchFn?: typeof fetch) => typeof fetch>(),
}));
vi.mock("../indexed-pools-server", () => ({ indexedExtrasFor }));
vi.mock("@arcos/inspector", async (original) => {
  const real = await original<typeof import("@arcos/inspector")>();
  explorerFetch.mockImplementation(real.explorerFetch);
  return { ...real, inspect, explorerFetch };
});

import { arcInspectChain, inspectChain } from "@arcos/chain";
import type { DailyBudget } from "../explorer-budget";
import { cachedInspection } from "../inspect-server";
import { processGlobal } from "../process-global";
import { explorerPacer } from "../server-rpc";

const KEY = {
  currency0: "0x0000000000000000000000000000000000000000",
  currency1: "0x470f09ae20163d5e243f6530fb328912a8fcb099",
  fee: 10_000,
  tickSpacing: 200,
  hooks: "0x83139c02ee291298baef473a775c2e996c066044",
} as const;

describe("cachedInspection", () => {
  it("hands the engine the index's pools for the token, hooked ones included", async () => {
    indexedExtrasFor.mockResolvedValue({ extraPools: [{ version: "v4", key: KEY }] });
    inspect.mockResolvedValue({ degraded: false } as Report);
    await cachedInspection("0x0000000000000000000000000000000000a6a6a1");
    expect(indexedExtrasFor).toHaveBeenCalledWith("0x0000000000000000000000000000000000a6a6a1");
    expect(inspect.mock.calls[0]![0].extraPools).toEqual([{ version: "v4", key: KEY }]);
    expect(inspect.mock.calls[0]![0]).not.toHaveProperty("v4Positions");
  });

  it("hands the engine the index's positions for the token's v4 pools when it has them", async () => {
    const v4Positions: V4PositionIndex = { cursor: 32_000_000, pools: { [`0x${"9e".repeat(32)}`]: { positions: [], truncated: false } } };
    indexedExtrasFor.mockResolvedValue({ extraPools: [{ version: "v4", key: KEY }], v4Positions });
    inspect.mockResolvedValue({ degraded: false } as Report);
    await cachedInspection("0x0000000000000000000000000000000000a6a6a3");
    expect(inspect.mock.calls.at(-1)![0].v4Positions).toEqual(v4Positions);
  });

  it("inspects without extra pools when the index has none to give", async () => {
    indexedExtrasFor.mockResolvedValue({ extraPools: [] });
    inspect.mockResolvedValue({ degraded: false } as Report);
    await cachedInspection("0x0000000000000000000000000000000000a6a6a2");
    expect(inspect.mock.calls.at(-1)![0].extraPools).toBeUndefined();
  });
});

describe("cachedInspection off Arc", () => {
  const BASE_USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
  let n = 0;
  /** A fresh address per case: the report cache is one per process, for every case in this file. */
  const fresh = () => `0x00000000000000000000000000000000000b${(++n).toString(16).padStart(4, "0")}` as `0x${string}`;

  afterEach(() => vi.unstubAllEnvs());

  it("refuses a chain the flag doesn't switch on, and every chain on the testnet site, inspecting nothing", async () => {
    vi.stubEnv("NEXT_PUBLIC_ARC_NETWORK", "mainnet");
    inspect.mockClear();
    await expect(cachedInspection(fresh(), "base")).rejects.toMatchObject({ name: "ChainNotEnabled" });
    vi.stubEnv("NEXT_PUBLIC_INSPECT_CHAINS", "base");
    await expect(cachedInspection(fresh(), "ethereum")).rejects.toMatchObject({ name: "ChainNotEnabled" });
    vi.stubEnv("NEXT_PUBLIC_ARC_NETWORK", "testnet");
    await expect(cachedInspection(fresh(), "base")).rejects.toMatchObject({ name: "ChainNotEnabled" });
    expect(inspect).not.toHaveBeenCalled();
  });

  it("inspects on the chain with its registry entry, asks Sourcify, and never reads the Arc index", async () => {
    vi.stubEnv("NEXT_PUBLIC_ARC_NETWORK", "mainnet");
    vi.stubEnv("NEXT_PUBLIC_INSPECT_CHAINS", "base");
    vi.stubEnv("BLOCKSCOUT_API_KEY", "proapi_test");
    indexedExtrasFor.mockClear();
    inspect.mockResolvedValue({ degraded: false } as Report);
    const token = fresh();
    await cachedInspection(token, "base");
    const input = inspect.mock.calls.at(-1)![0];
    expect(input).toMatchObject({ address: token, network: "mainnet", chain: { key: "base", chainId: 8453 }, explorerBase: "https://base.blockscout.com", unverifiedFails: false });
    expect(input.verifyFallback).toBeTruthy();
    expect(input.explorer).not.toBeNull();
    expect(input.explorerSkipped).toBeUndefined();
    expect(input.deadlineAt).toBeGreaterThan(Date.now());
    expect(indexedExtrasFor).not.toHaveBeenCalled();
    expect(input.extraPools).toBeUndefined();
  });

  it("keeps Arc's report and Base's of the same address apart", async () => {
    vi.stubEnv("NEXT_PUBLIC_ARC_NETWORK", "mainnet");
    vi.stubEnv("NEXT_PUBLIC_INSPECT_CHAINS", "base");
    indexedExtrasFor.mockResolvedValue({ extraPools: [] });
    inspect.mockResolvedValue({ degraded: false } as Report);
    inspect.mockClear();
    await cachedInspection(BASE_USDC, "base");
    await cachedInspection(BASE_USDC, "arc");
    await cachedInspection(BASE_USDC.toLowerCase() as `0x${string}`, "base");
    expect(inspect.mock.calls.map((c) => c[0].chain.key)).toEqual(["base", "arc"]);
  });

  it("leaves the explorer out, saying why, without a PRO key or with a budget of 0", async () => {
    vi.stubEnv("NEXT_PUBLIC_ARC_NETWORK", "mainnet");
    vi.stubEnv("NEXT_PUBLIC_INSPECT_CHAINS", "base");
    inspect.mockResolvedValue({ degraded: false } as Report);
    vi.stubEnv("BLOCKSCOUT_API_KEY", "none");
    await cachedInspection(fresh(), "base");
    expect(inspect.mock.calls.at(-1)![0]).toMatchObject({ explorer: null, explorerSkipped: "The explorer wasn't asked: this server has no key for it." });
    vi.stubEnv("BLOCKSCOUT_API_KEY", "proapi_test");
    // 0 switches these reads off: nothing was used up (explorer-budget.test.ts has the spent budget's words).
    vi.stubEnv("INSPECT_EXPLORER_DAILY_BUDGET", "0");
    await cachedInspection(fresh(), "base");
    expect(inspect.mock.calls.at(-1)![0]).toMatchObject({
      explorer: null,
      explorerSkipped: "The explorer wasn't asked: this server's explorer reads for chains other than Arc are switched off.",
    });
  });
});

describe("the gates on uncached inspections", () => {
  let n = 0;
  /** A fresh address per call: the report cache is one per process, for every case in this file. */
  const fresh = () => `0x00000000000000000000000000000000000c${(++n).toString(16).padStart(4, "0")}` as `0x${string}`;
  /** Inspections that run until `release` is called, as slow ones do. */
  const holding = () => {
    let release!: () => void;
    const held = new Promise<Report>((resolve) => {
      release = () => resolve({ degraded: false } as Report);
    });
    inspect.mockImplementation(() => held);
    return release;
  };

  afterEach(() => vi.unstubAllEnvs());

  it("gives the other chains 4 at once, all of them together, and never one of Arc's 8", async () => {
    vi.stubEnv("NEXT_PUBLIC_ARC_NETWORK", "mainnet");
    vi.stubEnv("NEXT_PUBLIC_INSPECT_CHAINS", "base,ethereum");
    indexedExtrasFor.mockResolvedValue({ extraPools: [] });
    const release = holding();
    const chains = [0, 1, 2, 3].map((i) => cachedInspection(fresh(), i % 2 === 0 ? "base" : "ethereum"));
    await expect(cachedInspection(fresh(), "base")).rejects.toMatchObject({ name: "InspectorBusy" });
    await expect(cachedInspection(fresh(), "ethereum")).rejects.toMatchObject({ name: "InspectorBusy" });
    // Arc still has all 8 of its own, as before there were other chains, and no more.
    const arc = Array.from({ length: 8 }, () => cachedInspection(fresh()));
    await expect(cachedInspection(fresh())).rejects.toMatchObject({ name: "InspectorBusy" });
    release();
    await Promise.all([...chains, ...arc]);
    // Each slot frees once its inspection settles.
    inspect.mockResolvedValue({ degraded: false } as Report);
    await expect(cachedInspection(fresh(), "base")).resolves.toMatchObject({ degraded: false });
    await expect(cachedInspection(fresh())).resolves.toMatchObject({ degraded: false });
  });

  it("keeps Arc's 8 to Arc: a full Arc gate leaves the other chains theirs", async () => {
    vi.stubEnv("NEXT_PUBLIC_ARC_NETWORK", "mainnet");
    vi.stubEnv("NEXT_PUBLIC_INSPECT_CHAINS", "base");
    indexedExtrasFor.mockResolvedValue({ extraPools: [] });
    const release = holding();
    const arc = Array.from({ length: 8 }, () => cachedInspection(fresh()));
    await expect(cachedInspection(fresh())).rejects.toMatchObject({ name: "InspectorBusy" });
    const base = [0, 1, 2, 3].map(() => cachedInspection(fresh(), "base"));
    await expect(cachedInspection(fresh(), "base")).rejects.toMatchObject({ name: "InspectorBusy" });
    release();
    await Promise.all([...arc, ...base]);
  });
});

describe("the explorer's queues", () => {
  let n = 0;
  /** A fresh address per call: the report cache is one per process, for every case in this file. */
  const fresh = () => `0x00000000000000000000000000000000000d${(++n).toString(16).padStart(4, "0")}` as `0x${string}`;

  afterEach(() => vi.unstubAllEnvs());

  // The PRO API's limit is per key, so every chain's explorer reads share one pacer; Arc's must never wait behind theirs.
  it("puts Arc's explorer reads in the pacer's first queue, and the other chains' in its second", async () => {
    vi.stubEnv("NEXT_PUBLIC_ARC_NETWORK", "mainnet");
    vi.stubEnv("NEXT_PUBLIC_INSPECT_CHAINS", "base,ethereum");
    indexedExtrasFor.mockResolvedValue({ extraPools: [] });
    inspect.mockResolvedValue({ degraded: false } as Report);
    explorerFetch.mockClear();
    await cachedInspection(fresh());
    await cachedInspection(fresh(), "base");
    await cachedInspection(fresh(), "ethereum");
    const { high, low } = explorerPacer();
    expect(explorerFetch).toHaveBeenCalledTimes(3);
    expect(explorerFetch.mock.calls.map(([turn]) => (turn === high ? "high" : turn === low ? "low" : "neither"))).toEqual(["high", "low", "low"]);
  });
});

describe("a 402 from the explorer", () => {
  const ARC = arcInspectChain("mainnet").chainId;
  const ETHEREUM = inspectChain("mainnet", "ethereum")!.chainId;
  const BASE = inspectChain("mainnet", "base")!.chainId;
  let n = 0;
  /** A fresh address per call: the report cache is one per process, for every case in this file. */
  const fresh = () => `0x00000000000000000000000000000000000e${(++n).toString(16).padStart(4, "0")}` as `0x${string}`;
  /** The chain ids the explorer was asked about, in order (the PRO API's path starts with one). */
  let asked: number[] = [];
  /** The explorer, answering each chain id with a status and a body, and any other with 200 `{}`. */
  const explorerAnswers = (answers: Record<number, [number, string]>) => {
    asked = [];
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      const chainId = Number(new URL(String(input)).pathname.split("/")[1]);
      asked.push(chainId);
      const [status, body] = answers[chainId] ?? [200, "{}"];
      return new Response(body, { status, headers: { "content-type": "application/json" } });
    });
  };
  /** This process's explorer budget, the one inspect-server.ts made. */
  const budget = () =>
    processGlobal<DailyBudget>("inspect.explorerBudget", () => {
      throw new Error("inspect-server.ts makes it");
    });
  /** What the engine was handed for an inspection of a fresh address on `chain`. The engine reads the explorer once. */
  const inspected = async (chain: "arc" | "ethereum" | "base") => {
    await cachedInspection(fresh(), chain);
    return inspect.mock.calls.at(-1)![0];
  };

  beforeEach(() => {
    vi.stubEnv("NEXT_PUBLIC_ARC_NETWORK", "mainnet");
    vi.stubEnv("NEXT_PUBLIC_INSPECT_CHAINS", "base,ethereum");
    vi.stubEnv("BLOCKSCOUT_API_KEY", "proapi_test");
    indexedExtrasFor.mockResolvedValue({ extraPools: [] });
    inspect.mockImplementation(async (input) => {
      await input.explorer?.token(input.address).catch(() => null);
      return { degraded: false } as Report;
    });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("switches the explorer off for the chain that answered it alone, says why, and asks again the next UTC day", async () => {
    // As on 2026-12-11, on Blockscout's free plan: Ethereum reads, and Base answers 402.
    explorerAnswers({ [BASE]: [402, JSON.stringify({ message: `Featured chain ${BASE} requires one of the following plans: Builder, Business, Pro` })] });
    const before = budget().remaining();
    expect(await inspected("ethereum")).toMatchObject({ explorer: expect.anything() });
    // The inspection that meets the 402 had asked: its own findings say the explorer didn't answer.
    expect(await inspected("base")).toMatchObject({ explorer: expect.anything() });
    const base = await inspected("base");
    expect(base).toMatchObject({ explorer: null, explorerSkipped: "The explorer wasn't asked: the Blockscout plan this site uses doesn't include Base." });
    const ethereum = await inspected("ethereum");
    expect(ethereum.explorer).not.toBeNull();
    expect(ethereum.explorerSkipped).toBeUndefined();
    expect(asked).toEqual([ETHEREUM, BASE, ETHEREUM]);
    // One count for every chain, the 402 included.
    expect(budget().remaining()).toBe(before - 3);

    // The next UTC day: the count and the refusal start again, and Base is asked again.
    const tomorrow = Date.now() + 24 * 60 * 60 * 1000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(tomorrow);
    try {
      expect(budget().remaining()).toBe(budget().limit());
      const nextDay = await inspected("base");
      expect(nextDay.explorer).not.toBeNull();
      expect(nextDay.explorerSkipped).toBeUndefined();
      expect(asked.at(-1)).toBe(BASE);
    } finally {
      clock.mockRestore();
    }
  });

  it("leaves Arc alone: its reads aren't counted, and a 402 on Arc refuses nothing", async () => {
    explorerAnswers({ [ARC]: [402, JSON.stringify({ message: `Featured chain ${ARC} requires one of the following plans: Builder` })] });
    const before = budget().remaining();
    expect(await inspected("arc")).toMatchObject({ explorer: expect.anything() });
    const arc = await inspected("arc");
    expect(arc.explorer).not.toBeNull();
    expect(arc.explorerSkipped).toBeUndefined();
    expect(budget().refused(ARC)).toBeUndefined();
    expect(budget().remaining()).toBe(before);
    // ...and the other chains read as before.
    const ethereum = await inspected("ethereum");
    expect(ethereum.explorer).not.toBeNull();
    expect(asked).toEqual([ARC, ARC, ETHEREUM]);
    expect(budget().remaining()).toBe(before - 1);
  });
});
