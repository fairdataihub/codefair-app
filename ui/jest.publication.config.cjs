module.exports = {
  clearMocks: true,
  collectCoverageFrom: [
    "server/api/**/release/zenodo/index.post.ts",
    "server/services/archival/{zenodo,zenodo-rdm,run-concurrently}.ts",
    "server/utils/{tokenCrypto,zenodoOAuthState}.ts",
  ],
  coverageProvider: "v8",
  coverageReporters: ["text", "json-summary", "lcov"],
  coverageThreshold: {
    global: { branches: 65, functions: 85, lines: 80, statements: 80 },
  },
  extensionsToTreatAsEsm: [".ts"],
  moduleNameMapper: { "^~/(.*)$": "<rootDir>/$1" },
  restoreMocks: true,
  roots: ["<rootDir>/tests/publication"],
  setupFilesAfterEnv: ["<rootDir>/tests/publication/setup.mjs"],
  testEnvironment: "node",
  testMatch: ["<rootDir>/tests/publication/**/*.test.mjs"],
  testTimeout: 15_000,
  transform: { "^.+\\.ts$": "<rootDir>/tests/publication/typescript.cjs" },
  watchman: false,
};
