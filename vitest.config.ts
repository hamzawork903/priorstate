import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    environment: "node",
    // Each test gets its own temporary store directory, so files never collide.
    pool: "threads",
  },
});
