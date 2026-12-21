import { defineConfig } from "vitest/config"
import react from "@vitejs/plugin-react"
import path from "node:path"

export default defineConfig({
  plugins: [react()],
  resolve: { alias: { "@": path.resolve(__dirname, ".") } },
  test: {
    environment: "jsdom",
    globalSetup: ["./tests/global-setup.mjs"],
    setupFiles: ["./tests/setup.tsx"],
    include: ["tests/**/*.test.{ts,tsx}"],
    fileParallelism: false,
    testTimeout: 20000,
    hookTimeout: 60000,
    css: false,
    coverage: {
      provider: "v8",
      include: ["app/**/*.{ts,tsx}", "components/**/*.{ts,tsx}", "hooks/**/*.{ts,tsx}", "lib/**/*.{ts,tsx}"],
      // Vendored shadcn/ui primitives and their hooks: third-party code, not ours to test.
      exclude: ["components/ui/**", "hooks/use-mobile.*", "hooks/use-toast.ts", "**/*.d.ts", "app/layout.tsx"],
      reporter: ["text-summary", "text", "lcov"],
      reportsDirectory: "coverage",
      // Vitest 5 counts statements from the AST, separately from lines (Vitest 3 reported the
      // same number for both). The same suite measures ~6 points lower on statements, so that
      // gate follows the new measurement; the lines gate stays at 90 %.
      thresholds: { lines: 90, statements: 87, branches: 80, functions: 75 },
    },
  },
})
