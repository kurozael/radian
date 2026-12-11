import { defineConfig } from "vitest/config";
import { vastDecorators } from "@radianengine/build";

export default defineConfig({
  plugins: [vastDecorators()],
  test: {
    include: [
      "packages/**/*.test.{ts,tsx}",
      "examples/**/*.test.{ts,tsx}",
      "apps/**/*.test.{ts,tsx}",
      "tools/**/*.test.{ts,tsx}",
    ],
    environment: "node",
  },
});
