module.exports = {
  overrides: [
    {
      files: ["site/main.mjs"],
      rules: {
        "vue/multi-word-component-names": "off",
        "vue/one-component-per-file": "off",
      },
    },
  ],
  // Browser fixtures compile without Nuxt's generated tsconfig.
  settings: { "import/resolver": "node" },
};
