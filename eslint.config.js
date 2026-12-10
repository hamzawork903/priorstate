// @ts-check
import eslint from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  { ignores: ["dist/**", "coverage/**", "node_modules/**"] },
  eslint.configs.recommended,
  ...tseslint.configs.recommendedTypeChecked,
  {
    languageOptions: {
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
    rules: {
      "@typescript-eslint/consistent-type-imports": "error",
      "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_" }],
      "no-restricted-globals": [
        "error",
        { name: "console", message: "Use the logger so output stays structured and redacted." },
      ],
      eqeqeq: ["error", "always", { null: "ignore" }],
    },
  },
  {
    files: ["test/**/*.ts"],
    rules: { "@typescript-eslint/no-non-null-assertion": "off" },
  },
  {
    // Developer scripts print to a terminal and are never shipped: they are
    // not in the package files list and not in the Docker image. They touch
    // no credentials and no vendor data, so the console rule, which exists to
    // keep secrets out of logs, has nothing to protect here.
    files: ["scripts/**/*.ts"],
    rules: { "no-restricted-globals": "off" },
  },
  {
    // Build configuration sits outside the TypeScript project, so the
    // type-aware rules have no type information for it.
    files: ["*.config.js", "*.config.ts"],
    extends: [tseslint.configs.disableTypeChecked],
    languageOptions: { parserOptions: { projectService: false, project: null } },
  },
);
