import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    environment: "node",
    coverage: {
      provider: "v8",
      reporter: ["text", "lcov"],
      reportsDirectory: "coverage",
      include: ["src/**/*.ts"],
      // Floors sit one point below the measured suite so an unrelated change
      // does not fail CI, while a real regression does.
      thresholds: {
        statements: 82,
        branches: 73,
        functions: 89,
        lines: 84,
      },
    },
  },
  resolve: {
    // Source files use NodeNext-style ".js" specifiers that point at ".ts"
    // files. Vite needs the extension removed to resolve them during tests.
    alias: [{ find: /^(\.{1,2}\/.*)\.js$/, replacement: "$1" }],
  },
});
