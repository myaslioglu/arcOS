import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { checkFiles } from "./walletconnect-json.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (file) => fs.readFileSync(path.join(root, file), "utf8");
const OURS = read("packages/walletconnect-safe-json/index.js");
const PUBLISHED = read("apps/web/src/providers/__tests__/fixtures/walletconnect-safe-json-1.0.2.cjs");
// A minified file that carries the published parser inside: WalletConnect's build of sign-client for a script tag.
const BUNDLED = read("node_modules/@walletconnect/sign-client/dist/index.umd.js");

describe("checkFiles", () => {
  it("passes files that hold this repo's parser, or none", () => {
    expect(checkFiles([["a.js", OURS], ["b.js", "export {};"]])).toEqual({ parsers: 1, problems: [] });
  });

  it("fails the published parser, on its own or inside a minified file", () => {
    expect(checkFiles([["a.js", PUBLISHED]]).problems).toEqual(["a.js: holds the published @walletconnect/safe-json"]);
    expect(checkFiles([["a.js", OURS], ["b.js", BUNDLED]]).problems).toEqual(["b.js: holds the published @walletconnect/safe-json"]);
  });

  it("fails the published parser beside this repo's in one file", () => {
    expect(checkFiles([["a.js", OURS + PUBLISHED]]).problems).toHaveLength(1);
  });

  it("fails a parser that is neither", () => {
    const { problems } = checkFiles([["a.js", PUBLISHED.replace(".match(", ".search(")]]);
    expect(problems).toEqual([expect.stringMatching(/^a\.js: holds a parser that isn't packages\/walletconnect-safe-json's/)]);
  });
});

describe("the command", () => {
  const made = [];
  afterAll(() => made.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true })));
  const run = (files) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "walletconnect-json-"));
    made.push(dir);
    fs.mkdirSync(path.join(dir, "chunks"));
    for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, "chunks", name), text);
    return spawnSync(process.execPath, [path.join(root, "scripts/walletconnect-json.mjs"), dir], { encoding: "utf8" });
  };

  it("exits 0 when every parser is this repo's, 1 when one isn't, and 2 when there is none to check", () => {
    expect(run({ "a.js": OURS }).status).toBe(0);
    const failed = run({ "a.js": OURS, "b.js": PUBLISHED });
    expect(failed.status).toBe(1);
    expect(failed.stderr).toContain(path.join("chunks", "b.js"));
    expect(run({ "a.js": "export {};" }).status).toBe(2);
  });

  it("checks when it is started through a link to it, too", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "walletconnect-json-"));
    made.push(dir);
    const link = path.join(dir, "check.mjs");
    fs.symlinkSync(path.join(root, "scripts/walletconnect-json.mjs"), link);
    expect(spawnSync(process.execPath, [link, path.join(root, "no-such-build")]).status).toBe(2);
  });

  it("exits 2 for a directory that isn't there", () => {
    const { status } = spawnSync(process.execPath, [path.join(root, "scripts/walletconnect-json.mjs"), path.join(root, "no-such-build")]);
    expect(status).toBe(2);
  });
});
