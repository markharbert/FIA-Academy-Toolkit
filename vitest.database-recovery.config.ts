import { defineConfig } from "vitest/config";

// Intentionally separate from the application/Vite config and DB-backed tests.
export default defineConfig({
  resolve: {
    alias: { "@shared": new URL("./shared", import.meta.url).pathname },
  },
  test: {
    environment: "node",
    include: ["server/*.recovery.test.ts"],
    testTimeout: 5_000,
    clearMocks: true,
  },
});
