import { configDefaults, defineConfig } from "vitest/config";
import baseConfig, { databaseHookTimeout } from "./vitest.config.js";

export default defineConfig({
  ...baseConfig,
  test: {
    ...baseConfig.test,
    include: ["typescript/frameworks/*/test/**/*.test.ts"],
    exclude: configDefaults.exclude,
    hookTimeout: databaseHookTimeout,
  },
});
