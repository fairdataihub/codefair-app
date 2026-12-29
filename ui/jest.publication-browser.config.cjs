module.exports = {
  ...require("./jest.publication.config.cjs"),
  collectCoverage: false,
  coverageThreshold: undefined,
  roots: ["<rootDir>/tests/browser"],
  testMatch: ["<rootDir>/tests/browser/**/*.test.mjs"],
  testTimeout: 30_000,
};
