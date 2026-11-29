import { resolve } from "node:path";
import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  resolve: { alias: { "@": resolve(import.meta.dirname, "src/renderer/src") } },
  test: {
    // Renderer tests run in jsdom; main-process tests opt into node with a file comment.
    environment: "jsdom",
    include: ["src/**/*.test.{ts,tsx}", "checks/**/*.test.ts"],
    css: { modules: { classNameStrategy: "non-scoped" } },
    testTimeout: 20000,
  },
});
