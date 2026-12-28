import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  {
    settings: { next: { rootDir: "apps/web/" } },
  },
  globalIgnores([
    "**/.next/**",
    "**/out/**",
    "**/build/**",
    "**/node_modules/**",
    "**/next-env.d.ts",
    ".superpowers/**",
    // The Solidity package's build output is not linted; its JS helper scripts (packages/contracts/scripts) are.
    "packages/contracts/out/**",
    "packages/contracts/cache/**",
    "packages/contracts/broadcast/**",
    // The functions bundle (esbuild output) and the folders its test builds into.
    "functions/deploy/**",
    "functions/.bundle-test-*/**",
    // The published file, kept byte for byte: what the tests compare this repo's copy of the parser with.
    "apps/web/src/providers/__tests__/fixtures/walletconnect-safe-json-1.0.2.cjs",
  ]),
]);

export default eslintConfig;
