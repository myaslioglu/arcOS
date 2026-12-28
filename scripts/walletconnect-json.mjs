#!/usr/bin/env node
// Checks that a build holds this repo's copy of WalletConnect's parser (packages/walletconnect-safe-json) and nowhere
// the published one, whose place it takes.
//
//   node scripts/walletconnect-json.mjs <dir> [<dir> ...]     (apps/web/.next/static, after `npm run build`)
//
// The web tests check what each WalletConnect package resolves to. This checks what the browser gets, so it also sees a
// copy that a package carries inside a file of its own. It looks for text that minifying keeps: an error message both
// versions throw, and an expression only one of them has.
//
// Exit codes: 0 every parser found is this repo's; 1 a file holds the published one; 2 there is no parser in the files,
// or no directory to look in (so the check would have passed without looking).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const PARSER = "Cannot safe json parse value of type";
const PUBLISHED = ".match(/^\\d+n$/)";
const OURS = "/^__proto__(:|$)/";

const count = (text, part) => text.split(part).length - 1;

/** How many parsers `files` ([name, text] pairs) hold, and what is wrong with each file whose parser isn't this repo's. */
export function checkFiles(files) {
  let parsers = 0;
  const problems = [];
  for (const [name, text] of files) {
    const found = count(text, PARSER);
    parsers += found;
    if (count(text, PUBLISHED) > 0) problems.push(`${name}: holds the published @walletconnect/safe-json`);
    else if (found !== count(text, OURS)) {
      problems.push(`${name}: holds a parser that isn't packages/walletconnect-safe-json's, or the minifier now writes that one's ${OURS} another way`);
    }
  }
  return { parsers, problems };
}

function* filesUnder(dir) {
  for (const entry of fs.readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const file = path.join(entry.parentPath, entry.name);
    yield [path.relative(dir, file), fs.readFileSync(file, "utf8")];
  }
}

function main(dirs) {
  if (dirs.length === 0) {
    console.error("walletconnect-json: give a directory of built files");
    return 2;
  }
  let failed = false;
  for (const dir of dirs) {
    let result;
    try {
      result = checkFiles(filesUnder(dir));
    } catch (error) {
      console.error(`walletconnect-json: ${dir}: ${error.message}`);
      return 2;
    }
    if (result.parsers === 0 && result.problems.length === 0) {
      console.error(`walletconnect-json: ${dir} holds no WalletConnect parser; nothing was checked`);
      return 2;
    }
    for (const p of result.problems) console.error(p);
    console.log(`walletconnect-json: ${dir}: ${result.parsers} ${result.parsers === 1 ? "parser" : "parsers"}, ${result.problems.length} not this repo's`);
    failed ||= result.problems.length > 0;
  }
  return failed ? 1 : 0;
}

/** Whether this file is the one node was started with (not imported by a test). A path that can't be resolved is "no". */
function isInvoked() {
  try {
    return Boolean(process.argv[1]) && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isInvoked()) process.exitCode = main(process.argv.slice(2));
