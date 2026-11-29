import js from "@eslint/js";
import reactHooks from "eslint-plugin-react-hooks";
import globals from "globals";
import tseslint from "typescript-eslint";

export default tseslint.config(
  { ignores: ["dist/**", "node_modules/**", "data/**"] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ["src/web/**/*.{ts,tsx}"],
    languageOptions: {
      globals: globals.browser
    },
    plugins: {
      "react-hooks": reactHooks
    },
    rules: {
      ...reactHooks.configs.recommended.rules
    }
  },
  {
    // Runs inside the sandbox image; page.evaluate callbacks run in the browser.
    files: ["docker/*.mjs"],
    languageOptions: {
      globals: { ...globals.node, ...globals.browser }
    }
  },
  {
    files: ["public/sw.js"],
    languageOptions: {
      globals: globals.serviceworker
    }
  },
  {
    files: ["src/server/**/*.ts", "*.ts", "*.js"],
    languageOptions: {
      globals: globals.node
    }
  }
);
