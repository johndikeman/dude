import tseslint from "typescript-eslint";
import jsdoc from "eslint-plugin-jsdoc";

export default tseslint.config(
  {
    ignores: ["node_modules/**", "result/**", "download.html"],
  },
  {
    files: ["**/*.js", "**/*.ts"],
    languageOptions: {
      parser: tseslint.parser,
      ecmaVersion: "latest",
      sourceType: "module",
    },
    plugins: {
      "@typescript-eslint": tseslint.plugin,
      jsdoc,
    },
    rules: {
      // the type system has `unknown` — there is never a good reason to reach
      // for `any` in this repo.
      "@typescript-eslint/no-explicit-any": "error",
      "jsdoc/reject-any-type": "error",
    },
  },
);
