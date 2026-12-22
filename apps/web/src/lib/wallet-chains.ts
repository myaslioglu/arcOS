import { defineChain, type Chain } from "viem";
import {
  arbitrum,
  arbitrumSepolia,
  avalanche,
  avalancheFuji,
  base,
  baseSepolia,
  mainnet,
  optimism,
  optimismSepolia,
  polygon,
  polygonAmoy,
  sepolia,
} from "viem/chains";
import { CHAINS, activeNetwork, type NetworkId } from "@arcos/chain";

/**
 * The chains a wallet session covers, for providers/wagmi.ts.
 *
 * Arc is where every app signs, so it comes first: wallets are asked to connect on the first chain. The chains Bridge
 * offers on the other side of Arc (apps/bridge/chains.ts) follow, for one reason: a WalletConnect session only lets the
 * page switch to a chain the session was opened with. wagmi's walletConnect connector builds that list from the config's
 * `chains` and nothing else (`optionalChains` in @wagmi/connectors' walletConnect.js, both in getProvider and in connect).
 * Without them, Bridge's mint on the destination chain asks the phone's wallet for `wallet_switchEthereumChain` to a
 * chain outside the session: WalletConnect's provider forwards such a request to the wallet (universal-provider's
 * `handleSwitchChain`), and Trust Wallet answered one by closing (2026-10-03, a burn on Arc whose mint on Base never
 * ran). For a chain inside the session the same request is answered by the provider itself, with no round trip to the
 * phone, and the transaction that follows is signed on that chain.
 *
 * Each destination chain is viem's own definition with its RPC endpoints replaced by App Kit's for that chain: those
 * are the hosts the site's connect-src already lists (lib/security-headers.ts, `CIRCLE_CONNECT`), since the kit's
 * adapter reads the chain through them; viem's defaults (ethereum.reth.rs, 11155111.rpc.thirdweb.com, ...) are not.
 * wagmi's `http()` transport and the WalletConnect provider's `rpcMap` both take the first of them.
 *
 * App Kit's id, chain id and RPC endpoints for each chain are copied here (`KIT`) rather than imported from
 * @circle-fin/app-kit/chains: providers/wagmi.ts loads this module on every page, and that module brings App Kit's chain
 * registry and zod with it, which only Swap and Bridge need. wallet-chains.test.ts checks the copy against the installed
 * App Kit's definitions, so a bump that changes one of them fails there.
 *
 * Adding a chain here changes what an existing WalletConnect session is checked against: wagmi's connector reads the
 * chains it asked for last time (`requestedChainsIds`) and treats a session that lacks a configured chain as stale, so
 * such a session is dropped on the next reload and the visitor pairs again, this time with every chain in the session.
 */

type KitDefinition = { chain: string; chainId: number; rpcEndpoints: readonly string[] };

/** One destination chain: App Kit's definition (the bridge id and RPC hosts) and viem's (what wagmi wants). */
export type DestinationChain = { kit: KitDefinition; viem: Chain };

/**
 * App Kit's definitions of the chains Bridge offers, as @circle-fin/app-kit/chains exports them (1.24.2), keyed by its
 * export names: the three fields this module uses, and no more.
 */
export const KIT = {
  Ethereum: { chain: "Ethereum", chainId: 1, rpcEndpoints: ["https://ethereum-rpc.publicnode.com", "https://ethereum.publicnode.com"] },
  Base: { chain: "Base", chainId: 8453, rpcEndpoints: ["https://mainnet.base.org", "https://base.publicnode.com"] },
  Arbitrum: { chain: "Arbitrum", chainId: 42161, rpcEndpoints: ["https://arb1.arbitrum.io/rpc"] },
  Optimism: { chain: "Optimism", chainId: 10, rpcEndpoints: ["https://mainnet.optimism.io"] },
  Polygon: { chain: "Polygon", chainId: 137, rpcEndpoints: ["https://polygon.publicnode.com", "https://polygon.drpc.org"] },
  Avalanche: { chain: "Avalanche", chainId: 43114, rpcEndpoints: ["https://api.avax.network/ext/bc/C/rpc"] },
  EthereumSepolia: { chain: "Ethereum_Sepolia", chainId: 11155111, rpcEndpoints: ["https://ethereum-sepolia-rpc.publicnode.com"] },
  BaseSepolia: { chain: "Base_Sepolia", chainId: 84532, rpcEndpoints: ["https://sepolia.base.org"] },
  ArbitrumSepolia: { chain: "Arbitrum_Sepolia", chainId: 421614, rpcEndpoints: ["https://sepolia-rollup.arbitrum.io/rpc"] },
  OptimismSepolia: { chain: "Optimism_Sepolia", chainId: 11155420, rpcEndpoints: ["https://sepolia.optimism.io"] },
  PolygonAmoy: {
    chain: "Polygon_Amoy_Testnet",
    chainId: 80002,
    rpcEndpoints: ["https://polygon-amoy-bor-rpc.publicnode.com", "https://polygon-amoy.drpc.org"],
  },
  AvalancheFuji: { chain: "Avalanche_Fuji", chainId: 43113, rpcEndpoints: ["https://api.avax-test.network/ext/bc/C/rpc"] },
} as const satisfies Record<string, KitDefinition>;

const MAINNET: DestinationChain[] = [
  { kit: KIT.Ethereum, viem: mainnet },
  { kit: KIT.Base, viem: base },
  { kit: KIT.Arbitrum, viem: arbitrum },
  { kit: KIT.Optimism, viem: optimism },
  { kit: KIT.Polygon, viem: polygon },
  { kit: KIT.Avalanche, viem: avalanche },
];

const TESTNET: DestinationChain[] = [
  { kit: KIT.EthereumSepolia, viem: sepolia },
  { kit: KIT.BaseSepolia, viem: baseSepolia },
  { kit: KIT.ArbitrumSepolia, viem: arbitrumSepolia },
  { kit: KIT.OptimismSepolia, viem: optimismSepolia },
  { kit: KIT.PolygonAmoy, viem: polygonAmoy },
  { kit: KIT.AvalancheFuji, viem: avalancheFuji },
];

/** The pairs for one network, each checked to be the same chain under both names. */
export function destinationChains(network: NetworkId): DestinationChain[] {
  const pairs = network === "mainnet" ? MAINNET : TESTNET;
  for (const { kit, viem } of pairs) {
    if (kit.chainId !== viem.id) throw new Error(`wallet-chains: ${kit.chain} is chain ${kit.chainId} to App Kit but ${viem.id} to viem`);
  }
  return pairs;
}

/** viem's chain with App Kit's RPC endpoints for it (see the module comment). */
function withKitRpc({ kit, viem }: DestinationChain): Chain {
  return defineChain({ ...viem, rpcUrls: { default: { http: [...kit.rpcEndpoints] } } });
}

/**
 * The wagmi config's chain list for a network: that network's Arc first, the other network's Arc (so a wallet on the
 * wrong Arc is still a known chain), then the chains Bridge offers on that network.
 */
export function walletChains(network: NetworkId = activeNetwork()): readonly [Chain, Chain, ...Chain[]] {
  const other: NetworkId = network === "mainnet" ? "testnet" : "mainnet";
  return [CHAINS[network], CHAINS[other], ...destinationChains(network).map(withKitRpc)];
}
