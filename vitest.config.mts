import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// Local settings (database addresses). Tests never use the main app database.
if (existsSync(".env.local")) process.loadEnvFile(".env.local");

const src = fileURLToPath(new URL("./src", import.meta.url));
const testDb =
  process.env.TEST_DATABASE_URL ?? "postgres://haulage:haulage-local-only@localhost:54329/haulage_test";

export default defineConfig({
  resolve: { alias: { "@": src } },
  test: {
    projects: [
      {
        extends: true,
        test: {
          name: "unit",
          include: ["tests/unit/**/*.test.ts"],
          environment: "node",
        },
      },
      {
        extends: true,
        test: {
          name: "integration",
          include: ["tests/integration/**/*.test.ts"],
          environment: "node",
          globalSetup: ["tests/integration/global-setup.ts"],
          fileParallelism: false,
          testTimeout: 30_000,
          hookTimeout: 60_000,
          env: {
            DATABASE_URL: testDb,
            TEST_DATABASE_URL: testDb,
            FILE_STORAGE_DIR: mkdtempSync(path.join(tmpdir(), "haulage-test-files-")),
            SECRETS_DIR: mkdtempSync(path.join(tmpdir(), "haulage-test-secrets-")),
            APP_SECRETS_KEY: "",
            // Test keys are never sent to Anthropic.
            SCAN_KEY_CHECK: "off",
            DB_POOL_MAX: "5",
          },
        },
      },
    ],
  },
});
