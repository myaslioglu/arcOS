import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { inspect } from "node:util";
import type { EthereumProvider } from "@walletconnect/ethereum-provider";
import { afterEach, describe, expect, it, vi } from "vitest";
import { injected } from "wagmi/connectors";
import { inMemoryRelay } from "./fixtures/walletconnect-relay";

// Every WalletConnect package parses with @walletconnect/safe-json: what a wallet sends, and what the page kept of it.
// The repo's own copy (packages/walletconnect-safe-json) takes the published one's place and leaves out what would name
// Object.prototype. These tests run WalletConnect's real clients, a wallet's and the page's, over an in-memory relay, so
// a message takes the path it takes on the site: relay frame, decryption, parser, sign-client's checks, provider.

// WalletConnect picks its socket when it loads, and shares one core between the clients of a page unless told not to:
// here the page and the wallet live in one process.
vi.stubGlobal("WebSocket", inMemoryRelay());
vi.stubEnv("DISABLE_GLOBAL_CORE", "true");

type Page = InstanceType<typeof EthereumProvider>["signer"];
type Wallet = Page["client"];
type Init<Client> = { init(options: object): Promise<Client> };

// The packages as @walletconnect/ethereum-provider loads them, and the older provider Reown's AppKit brings along.
const repo = path.resolve(import.meta.dirname, "../../../../..");
const fromHere = createRequire(import.meta.url);
const fromProvider = createRequire(fromHere.resolve("@walletconnect/ethereum-provider"));
const fromAppKit = createRequire(fromProvider.resolve("@reown/appkit"));
const { default: SignClient } = fromProvider("@walletconnect/sign-client") as { default: Init<Wallet> };
const UniversalProvider = (from: NodeJS.Require) => (from("@walletconnect/universal-provider") as { default: Init<Page> }).default;
const PROVIDERS = [
  { version: "2.21.8", Provider: UniversalProvider(fromProvider) },
  { version: "2.21.0", Provider: UniversalProvider(fromAppKit) },
];
type Codec = { safeJsonParse(text: unknown): unknown; safeJsonStringify(value: unknown): string };
const codec = createRequire(fromProvider.resolve("@walletconnect/core"))("@walletconnect/safe-json") as Codec;

const OPTIONS = {
  projectId: "test",
  relayUrl: "wss://relay.test",
  logger: "silent",
  metadata: { name: "Test", description: "", url: "https://app.test", icons: [] },
  disableProviderPing: true,
};
const ACCOUNT = "eip155:5042:0x1111111111111111111111111111111111111111";
const ASKED = { chains: ["eip155:5042"], methods: ["personal_sign"], events: ["chainChanged"], rpcMap: { 5042: "https://rpc.test" } };
/** What a wallet approves, as the JSON it sends, with `chains` as given. */
const approval = (chains: string) =>
  `{"eip155":{"accounts":["${ACCOUNT}"],"methods":["personal_sign"],"events":["chainChanged"],"chains":${chains}}}`;

/** Connects the page to a new wallet that approves with `approved`, over the relay, as scanning the QR code does. */
async function connect(page: Page, approved: string): Promise<void> {
  const wallet = await SignClient.init(OPTIONS);
  // A wallet needn't check what it approves, as this client would.
  Object.assign(wallet.engine, { isValidApprove: async () => {} });
  wallet.on("session_proposal", ({ id }) => void wallet.approve({ id, namespaces: JSON.parse(approved) }));
  const uri = new Promise<string>((resolve) => page.on("display_uri", resolve));
  const connected = page.connect({ optionalNamespaces: { eip155: ASKED } });
  await wallet.core.pairing.pair({ uri: await uri });
  await connected;
}

// The prototypes every object in the page shares, as they are before a wallet has sent anything.
const PROTOTYPES = [Object, Array, String, Number, Boolean, Function].map((c) => ({ name: `${c.name}.prototype`, of: c.prototype as object }));
const entries = (of: object) => Reflect.ownKeys(of).map((key) => [key, Object.getOwnPropertyDescriptor(of, key)!] as const);
const BEFORE = PROTOTYPES.map(({ of }) => new Map(entries(of)));

/** What has been added to those prototypes or changed on them, by name. */
function changedPrototypes(): string[] {
  return PROTOTYPES.flatMap(({ name, of }, i) =>
    entries(of).flatMap(([key, now]) => (BEFORE[i]!.get(key)?.value === now.value && BEFORE[i]!.has(key) ? [] : [`${name}.${String(key)}`])),
  );
}

// A failing case must not leave a changed prototype behind for the cases after it, or for the test runner.
afterEach(() => {
  PROTOTYPES.forEach(({ of }, i) => {
    for (const key of Reflect.ownKeys(of)) {
      const was = BEFORE[i]!.get(key);
      if (was) Object.defineProperty(of, key, was);
      else Reflect.deleteProperty(of, key);
    }
  });
});

describe.each(PROVIDERS)("what a wallet sends to WalletConnect's provider $version", ({ Provider }) => {
  it("connects a wallet and keeps its answer as it was sent", async () => {
    const page = await Provider.init(OPTIONS);
    await connect(page, approval('["eip155:5042","eip155:8453"]'));
    expect(page.session?.namespaces).toEqual(JSON.parse(approval('["eip155:5042","eip155:8453"]')));
    expect(page.namespaces?.eip155?.chains).toEqual(["eip155:5042", "eip155:8453"]);
    expect(changedPrototypes()).toEqual([]);
  });

  it.each([
    ["in place of the first chain", '[{"__proto__":{"sent":"by a wallet","big":"5n"}}]'],
    ["after a chain, deeper", '["eip155:5042",{"a":[{"b":{"__proto__":{"sent":true}}}]}]'],
    ["written with escapes", '[{"\\u005f_proto\\u005f_":{"sent":true}}]'],
    ["one inside another", '[{"__proto__":{"__proto__":{"sent":true},"sent":true}}]'],
    ["over what is there already", '[{"__proto__":{"toString":1,"hasOwnProperty":{"sent":true}}}]'],
  ])("changes no prototype for a __proto__ key in the session's namespaces: %s", async (_, chains) => {
    const page = await Provider.init(OPTIONS);
    await connect(page, approval(chains));
    expect(page.session?.namespaces.eip155?.accounts).toEqual([ACCOUNT]);
    expect(changedPrototypes()).toEqual([]);
  });

  it("passes on keys that only look like it, and they reach no prototype", async () => {
    const chains = '[{"constructor":{"prototype":{"sent":true}}},{"prototype":{"sent":true}},{"a":{"constructor":{"constructor":{"sent":true}}}},{"proto":1}]';
    const page = await Provider.init(OPTIONS);
    await connect(page, approval(chains));
    expect(page.session?.namespaces.eip155?.chains).toEqual(JSON.parse(chains));
    expect(changedPrototypes()).toEqual([]);
    expect(Object.keys(Object)).toEqual([]);
  });
});

// A reload restores the session from the browser's storage and merges what the provider kept with it. WalletConnect keeps
// it in IndexedDB, which it reads through unstorage's own parser (destr), and in localStorage where there is no IndexedDB;
// once there is one, it moves what localStorage holds there. Its browser build is loaded by file, since Node would get
// another one, and has a localStorage of its own to fall back on, as Node has none.
describe("a session restored from the browser's storage", () => {
  type Storage = { getItem(key: string): Promise<unknown>; setItem(key: string, value: unknown): Promise<void> };
  const file = path.join(path.dirname(createRequire(fromProvider.resolve("@walletconnect/core")).resolve("@walletconnect/keyvaluestorage")), "index.es.js");

  /** The little of IndexedDB that idb-keyval asks for: one object store. */
  function indexedDb() {
    const rows = new Map<string, unknown>();
    const request = <T,>(result: T) => {
      const pending: { result: T; onsuccess?: () => void } = { result };
      setTimeout(() => pending.onsuccess?.(), 0);
      return pending;
    };
    const objectStore = () => ({
      get: (key: string) => request(rows.get(key)),
      getAllKeys: () => request([...rows.keys()]),
      put: (value: unknown, key: string) => void rows.set(key, value),
      delete: (key: string) => void rows.delete(key),
      transaction: request(undefined),
    });
    return { open: () => request({ transaction: () => ({ objectStore }) }) };
  }

  it.each([
    { kept: "in localStorage", before: undefined, after: undefined },
    { kept: "in IndexedDB", before: indexedDb(), after: "the same" as const },
    { kept: "in localStorage, then moved to IndexedDB", before: undefined, after: indexedDb() },
  ])("changes no prototype for a __proto__ key kept $kept", async ({ before, after }) => {
    vi.resetModules();
    const { KeyValueStorage } = (await import(file)) as { KeyValueStorage: new () => Storage };
    const { Provider } = PROVIDERS[0]!;

    vi.stubGlobal("indexedDB", before);
    const storage = new KeyValueStorage();
    const page = await Provider.init({ ...OPTIONS, storage });
    await connect(page, approval('["eip155:5042"]'));
    const key = `wc@2:universal_provider:/optionalNamespaces${page.session!.topic}`;
    const kept = JSON.stringify(await storage.getItem(key));
    expect(kept).toContain('"chains":["eip155:5042"]');
    await storage.setItem(key, kept.replace('"chains":["eip155:5042"', '"chains":["eip155:5042",{"__proto__":{"kept":true}}'));

    vi.stubGlobal("indexedDB", after === "the same" ? before : after);
    const reloaded = await Provider.init({ ...OPTIONS, storage: after === "the same" ? storage : new KeyValueStorage() });
    expect(changedPrototypes()).toEqual([]);
    expect(reloaded.session?.topic).toBe(page.session?.topic);
    expect(reloaded.optionalNamespaces?.eip155?.chains).toEqual(["eip155:5042", {}]);
  });

  // What was stored before this parser took over came through the published one. With what wagmi.ts passes to WalletConnect,
  // the page stores under other names since then.
  it("isn't one stored under WalletConnect's own names", async () => {
    const given = vi.fn<(options: { customStoragePrefix?: string }) => ReturnType<typeof injected>>(() => injected());
    vi.resetModules();
    vi.doMock("../lazyWalletConnect", () => ({ lazyWalletConnect: given }));
    vi.stubEnv("NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID", "test");
    await import("../wagmi");
    const { customStoragePrefix } = given.mock.calls[0]![0];

    vi.stubGlobal("indexedDB", indexedDb());
    const { KeyValueStorage } = (await import(file)) as { KeyValueStorage: new () => Storage };
    const { Provider } = PROVIDERS[0]!;
    const before = { ...OPTIONS, storage: new KeyValueStorage() };
    const site = { ...before, customStoragePrefix };
    const reloadedAfterConnecting = async (options: object) => {
      const page = await Provider.init(options);
      await connect(page, approval('["eip155:5042"]'));
      return { page, reloaded: await Provider.init(options) };
    };

    const old = await reloadedAfterConnecting(before);
    expect(old.reloaded.session?.topic).toBe(old.page.session!.topic);
    expect((await Provider.init(site)).session).toBeUndefined();
    const own = await reloadedAfterConnecting(site);
    expect(own.reloaded.session?.topic).toBe(own.page.session!.topic);
  });
});

describe("the parser itself", () => {
  // The published file, as it is on npm: what every message is compared with.
  const PUBLISHED = path.join(import.meta.dirname, "fixtures/walletconnect-safe-json-1.0.2.cjs");
  const published = fromHere(PUBLISHED) as Codec;
  /** Everything that can differ between two parsed values: types, bigints, the order of the keys, holes, prototypes. */
  const shown = (value: unknown) => inspect(value, { depth: null, maxArrayLength: null, maxStringLength: null, showHidden: true });

  it("is compared with the published 1.0.2, unchanged", () => {
    const digest = createHash("sha256").update(readFileSync(PUBLISHED)).digest("hex");
    expect(digest).toBe("3436a8883a837f3b4143bdc143cba3084cef317d2b3f064fbe779223a70bcdae");
  });

  it.each([
    ["a proposal's answer", '{"id":1766900000000001,"jsonrpc":"2.0","result":{"relay":{"protocol":"irn"},"responderPublicKey":"a1b2"}}'],
    ["a settled session", `{"id":1766900000000002,"jsonrpc":"2.0","method":"wc_sessionSettle","params":{"relay":{"protocol":"irn"},"namespaces":${approval('["eip155:5042"]')},"controller":{"publicKey":"c3","metadata":{"name":"W\\u00e4llet 🦊","icons":[]}},"expiry":1767500000}}`],
    ["a signature", '{"id":1,"jsonrpc":"2.0","result":"0x1234567890123456789012345678901234567890"}'],
    ["an error", '{"id":1,"jsonrpc":"2.0","error":{"code":5000,"message":"User rejected."}}'],
    ["bigints it wrote itself", '{"a":"5n","b":["0n","-5n","00012n","12n ","n","12N"],"c":"123456789012345678901234567890n"}'],
    ["numbers around the largest safe one", "[9007199254740990,9007199254740991,9007199254740992,9007199254740999,-9007199254740993,99007199254740991]"],
    ["numbers of 17 digits and more", '{"a":12345678901234567,"b":[123456789012345678,1234567890123456789012345678901234567890],"c":12345678901234567}'],
    ["long decimals and exponents", "[0.12345678901234567,1.5,1e21,1E-7,-0,12345678901234567.5,1e400]"],
    ["digits inside text", '{"a":"id 12345678901234567 here","b":"x:12345678901234567","c":"[12345678901234567]","d":"{\\"n\\":12345678901234567}"}'],
    ["spaces between the digits and what follows", "[ 12345678901234567 , 12345678901234567\n]"],
    ["the same key twice", '{"a":1,"a":{"b":2},"b":3}'],
    ["keys that are numbers", '{"2":"b","1":"a","-1":"c","01":"d"}'],
    ["keys that look like the one left out", '{"constructor":{"prototype":{"a":1}},"prototype":{},"proto":1,"_proto_":2,"__proto":3,"proto__":4,"__PROTO__":5," __proto__":6,"__proto__ ":7}'],
    ["text that only looks like what reads as null", '["x:__proto__","x__proto__:1"," __proto__:1","__proto__x","__proto","__PROTO__:1","_"]'],
    ["names every object has", '{"toString":1,"valueOf":null,"hasOwnProperty":{"a":[]},"length":3,"then":true}'],
    ["nothing but a value", "null"],
    ["nothing but text", '"text"'],
    ["nothing but a number", "12345678901234567890"],
    ["empty text", ""],
    ["text that isn't JSON", "wc:7f6e@2?relay-protocol=irn&symKey=587d"],
    ["JSON cut short", '{"a":[1,2'],
  ])("reads %s as the published one does", (_, text) => {
    expect(shown(codec.safeJsonParse(text))).toBe(shown(published.safeJsonParse(text)));
    expect(codec.safeJsonStringify(codec.safeJsonParse(text))).toBe(published.safeJsonStringify(published.safeJsonParse(text)));
  });

  it.each([undefined, null, 5, 5n, true, {}, [], () => {}])("refuses %s with the published one's words", (value) => {
    const words = (parse: Codec["safeJsonParse"]) => {
      try {
        return `no error: ${shown(parse(value))}`;
      } catch (error) {
        return String(error);
      }
    };
    expect(words(codec.safeJsonParse)).toMatch(/^Error: Cannot safe json parse value of type /);
    expect(words(codec.safeJsonParse)).toBe(words(published.safeJsonParse));
  });

  it("reads 20,000 made-up messages as the published one does", () => {
    // mulberry32: the same messages on every run, so a failure can be run again.
    let state = 20261228;
    const random = () => {
      state = (state + 0x6d2b79f5) | 0;
      let t = Math.imul(state ^ (state >>> 15), 1 | state);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const below = (n: number) => Math.floor(random() * n);
    const pick = <T,>(from: readonly T[]) => from[below(from.length)]!;
    const digits = (n: number) => Array.from({ length: n }, () => below(10)).join("").replace(/^0+(?=\d)/, "");
    const space = () => pick(["", "", "", " ", "\n", "\t "]);
    const KEYS = ["id", "params", "constructor", "prototype", "__proto", "toString", "0", "17", "", "eip155:1", "é🦊", "a\\\"b", "\\u0061", "x:y"];
    const text = () => pick([() => pick(KEYS), () => `${digits(1 + below(30))}n`, () => digits(1 + below(30)), () => `eip155:${digits(20)}:0x${digits(6)}`, () => "\\\\n\\n\\/", () => ""])();
    const number = () => pick(["", "-"]) + pick([() => digits(1 + below(4)), () => digits(14 + below(12)), () => `90071992547409${digits(2)}`, () => `${digits(2)}.${digits(1 + below(20))}`, () => `${digits(3)}e${pick(["", "+", "-"])}${below(30)}`])();
    const value = (depth: number): string => {
      const list = (item: () => string) => Array.from({ length: below(5) }, () => space() + item() + space()).join(",");
      const nested = [() => `[${list(() => value(depth - 1))}]`, () => `{${list(() => `"${pick(KEYS)}"${space()}:${space()}${value(depth - 1)}`)}}`];
      const plain = [() => `"${text()}"`, number, () => pick(["true", "false", "null"])];
      return pick(depth > 0 ? [...nested, ...nested, ...plain] : plain)();
    };
    let objects = 0;
    for (let i = 0; i < 20_000; i += 1) {
      const message = random() < 0.03 ? value(4).slice(1) : value(4);
      const read = published.safeJsonParse(message);
      if (typeof read === "object") objects += 1;
      if (shown(codec.safeJsonParse(message)) !== shown(read)) expect.fail(`differs for ${message}`);
    }
    // Most of them must have parsed, or this compared little but text handed back as it came.
    expect(objects).toBeGreaterThan(5_000);
  });

  it("leaves out __proto__ keys at every depth, and nothing beside them", () => {
    const text = '{"a":1,"__proto__":{"b":2},"c":[{"__proto__":[]},{"d":{"__proto__":null,"e":"5n"}}],"\\u005f\\u005fproto__":3}';
    expect(shown(codec.safeJsonParse(text))).toBe(shown({ a: 1, c: [{}, { d: { e: 5n } }] }));
  });

  it("reads text that is __proto__ or starts with __proto__: as null, wherever it is", () => {
    const text = '{"a":"__proto__:x","b":["c",["__proto__"]],"d":"\\u005f_proto__:"}';
    expect(shown(codec.safeJsonParse(text))).toBe(shown({ a: null, b: ["c", [null]], d: null }));
  });
});

// npm puts packages/walletconnect-safe-json where the registry's @walletconnect/safe-json would go, because it carries
// that name and the version WalletConnect's packages ask for. Should either change, npm would fetch the published one.
describe("package-lock.json", () => {
  const lock = JSON.parse(readFileSync(path.join(repo, "package-lock.json"), "utf8")) as {
    packages: Record<string, { resolved?: string; link?: boolean; dependencies?: Record<string, string> }>;
  };
  const NAME = "@walletconnect/safe-json";
  const OURS = "packages/walletconnect-safe-json";

  it(`has one ${NAME}, the repo's own`, () => {
    const copies = Object.entries(lock.packages).filter(([key]) => key.endsWith(`node_modules/${NAME}`));
    expect(copies).toEqual([[`node_modules/${NAME}`, { resolved: OURS, link: true }]]);
  });

  it("gives it to every package that asks for one", () => {
    const users = Object.entries(lock.packages).filter(([, entry]) => entry.dependencies?.[NAME]);
    expect(users.length).toBeGreaterThan(10);
    for (const [key] of users) {
      expect(createRequire(path.join(repo, key, "package.json")).resolve(NAME), key).toBe(path.join(repo, OURS, "index.js"));
    }
  });
});
