import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [react()],
  test: {
    include: ["src/**/*.test.{ts,tsx}"],
    setupFiles: ["./src/web/test-setup.ts"],
    // Full-app UI tests take ~1 s alone but can pass 5 s (the default) on a loaded CI runner.
    testTimeout: 20_000
  }
});
