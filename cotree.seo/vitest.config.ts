import { mkdirSync, mkdtempSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const temporaryRoot = process.env.COTREE_TEST_TMPDIR
  ? path.resolve(process.env.COTREE_TEST_TMPDIR)
  : path.join(repoRoot, ".cotree", "tmp");
mkdirSync(temporaryRoot, { recursive: true });
const testTemporaryDirectory = mkdtempSync(path.join(temporaryRoot, "vitest-seo-"));
for (const name of ["TMPDIR", "TMP", "TEMP"]) process.env[name] = testTemporaryDirectory;
const testCoTreeHome = mkdtempSync(path.join(testTemporaryDirectory, "cotree-seo-home-"));

export default defineConfig({
  resolve: {
    alias: [
      { find: "@cotree/plugin-sdk/theme.css", replacement: path.join(repoRoot, "packages/plugin-sdk/theme.css") },
      { find: "@cotree/plugin-sdk/ui", replacement: path.join(repoRoot, "packages/plugin-sdk/src/ui.ts") },
      { find: "@cotree/plugin-sdk", replacement: path.join(repoRoot, "packages/plugin-sdk/src/index.ts") }
    ]
  },
  test: {
    include: ["plugins/cotree.seo/tests/**/*.test.ts"],
    globals: false,
    restoreMocks: true,
    testTimeout: 30_000,
    hookTimeout: 30_000,
    env: {
      TMPDIR: testTemporaryDirectory,
      TMP: testTemporaryDirectory,
      TEMP: testTemporaryDirectory,
      COTREE_HOME: testCoTreeHome,
      COTREE_CONTROL_STATE_DIR: path.join(testCoTreeHome, "control"),
      COTREE_STORAGE_MODE: "workspace"
    }
  }
});
