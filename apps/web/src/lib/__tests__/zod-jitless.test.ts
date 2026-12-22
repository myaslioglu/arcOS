import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { config } from "zod";

// lib/zod-jitless.ts must run before any @circle-fin module is evaluated. This reads the sources' import graph: the
// only ways into a module that loads Circle's code are the manifests of Swap and Bridge, and both wait for it first.

const SRC = path.resolve(import.meta.dirname, "..", "..");
const relative = (file: string) => path.relative(SRC, file).split(path.sep).join("/");

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) return name === "__tests__" ? [] : sources(full);
    return /\.(ts|tsx)$/.test(name) ? [full] : [];
  });
}

/** The file an app import names, or the package's own name. */
function resolve(from: string, specifier: string): string {
  const base = specifier.startsWith("@/") ? path.join(SRC, specifier.slice(2)) : specifier.startsWith(".") ? path.resolve(path.dirname(from), specifier) : null;
  if (base === null) return specifier;
  return [`${base}.ts`, `${base}.tsx`, path.join(base, "index.ts"), path.join(base, "index.tsx"), base].find((f) => existsSync(f)) ?? base;
}

type Module = { file: string; text: string; imports: string[]; dynamic: string[] };

/** What a module loads when it runs (type-only imports load nothing), and what it `import()`s later. */
function read(file: string): Module {
  const text = readFileSync(file, "utf8");
  const found: Module = { file, text, imports: [], dynamic: [] };
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const clause = node.importClause;
      const named = clause?.namedBindings;
      const typesOnly = clause?.isTypeOnly || (!clause?.name && named && ts.isNamedImports(named) && named.elements.length > 0 && named.elements.every((e) => e.isTypeOnly));
      if (!typesOnly) found.imports.push(resolve(file, node.moduleSpecifier.text));
    } else if (ts.isExportDeclaration(node) && !node.isTypeOnly && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      found.imports.push(resolve(file, node.moduleSpecifier.text));
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const [arg] = node.arguments;
      if (arg && ts.isStringLiteral(arg)) found.dynamic.push(resolve(file, arg.text));
    }
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS));
  return found;
}

describe("zod's eval, turned off before Circle's App Kit loads", () => {
  const modules = new Map(sources(SRC).map((file) => [file, read(file)]));
  const loads = (from: string, wanted: (id: string) => boolean, seen = new Set<string>()): boolean => {
    if (wanted(from)) return true;
    if (seen.has(from)) return false;
    seen.add(from);
    return (modules.get(from)?.imports ?? []).some((id) => loads(id, wanted, seen));
  };
  const loadsCircle = (id: string) => loads(id, (i) => i.startsWith("@circle-fin/"));

  it("has two ways in, the manifests of Swap and Bridge, and each waits for zod-jitless first", () => {
    const waysIn = [...modules.values()].filter((m) => m.dynamic.some(loadsCircle));
    expect(waysIn.map((m) => relative(m.file)).sort()).toEqual(["apps/bridge/manifest.ts", "apps/swap/manifest.ts"]);
    for (const m of waysIn) {
      expect(m.dynamic.filter(loadsCircle), relative(m.file)).toHaveLength(1);
      expect(m.text, relative(m.file)).toContain('load: () => import("@/lib/zod-jitless").then(() => import("./Window")),');
    }
  });

  it("reaches neither Circle's code nor zod from a page's or a route's own imports", () => {
    const entries = [...modules.keys()].filter((file) => relative(file).startsWith("app/"));
    expect(entries.length).toBeGreaterThan(0);
    const inFirstLoad = (id: string) => /^(@circle-fin\/|zod(\/|$))/.test(id);
    expect(entries.filter((file) => loads(file, inFirstLoad)).map(relative)).toEqual([]);
    // The walk itself works: it follows Swap's window to App Kit.
    expect(loadsCircle(path.join(SRC, "apps/swap/Window.tsx"))).toBe(true);
  });

  it("sets the setting on the zod Circle's packages load", async () => {
    await import("../zod-jitless");
    expect(config().jitless).toBe(true);
  });
});
