import reactHooks from "eslint-plugin-react-hooks";
import { uprivEslint, uprivPromiseChecked } from "../../js-lint/eslint.js";

export default uprivEslint({
  files: ["**/*.{ts,tsx}"],
  tsconfigRootDir: import.meta.dirname,
  ignores: [
    "dist",
    "android",
    "ios",
    ".expo",
    "node_modules",
    "modules/upriv-core/android",
    "modules/upriv-core/ios",
  ],
  extraPlugins: {
    "react-hooks": reactHooks,
  },
  extraRules: {
    ...reactHooks.configs.recommended.rules,
    "@typescript-eslint/no-require-imports": "off",
    "@typescript-eslint/no-restricted-imports": [
      "error",
      {
        paths: [
          {
            name: "react-native",
            importNames: ["TextInput"],
            message: "Use AppTextInput, which keeps what is typed out of what the keyboard learns.",
            allowTypeImports: true,
          },
          {
            name: "react-native",
            importNames: ["Text"],
            message:
              "Use Text of components/ui, which is measured again when the phone's letters change.",
            allowTypeImports: true,
          },
        ],
      },
    ],
  },
  extraConfigs: [
    uprivPromiseChecked({
      files: ["src/**/*.{ts,tsx}"],
      project: ["./tsconfig.json"],
      tsconfigRootDir: import.meta.dirname,
    }),
  ],
});
