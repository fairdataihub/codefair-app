module.exports = {
  ...require("./jest.publication.config.cjs"),
  collectCoverage: false,
  roots: ["<rootDir>/tests/live"],
  setupFilesAfterEnv: [],
  testMatch: ["<rootDir>/tests/live/**/*.test.mjs"],
  testTimeout: 240_000,
};
