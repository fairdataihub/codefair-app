import { expect, test } from "@jest/globals";
import { assertLiveDestination, liveConfig } from "./live-config.mjs";

const env = {
  CODEFAIR_RUN_LIVE_PUBLICATION_TESTS: "1",
  CODEFAIR_TEST_GITHUB_REPOSITORY: "fixture-owner/codefair-release-repro-test",
  CODEFAIR_TEST_GITHUB_TOKEN: "fixture-github",
  CODEFAIR_TEST_SANDBOX_ZENODO_TOKEN: "fixture-zenodo",
};

test("live tests require explicit opt-in and dedicated credentials", () => {
  expect(() => liveConfig({})).toThrow("CODEFAIR_RUN_LIVE_PUBLICATION_TESTS");
  expect(() => liveConfig({ ...env, CODEFAIR_TEST_GITHUB_TOKEN: "" })).toThrow(
    "CODEFAIR_TEST_GITHUB_TOKEN",
  );
  expect(() =>
    liveConfig({
      ...env,
      CODEFAIR_TEST_GITHUB_REPOSITORY: "fairdataihub/codefair-app",
    }),
  ).toThrow("explicitly named");
});

test("the production Zenodo test token is never a fallback for a missing sandbox token", () => {
  expect(() =>
    liveConfig({
      ...env,
      CODEFAIR_TEST_SANDBOX_ZENODO_TOKEN: "",
      CODEFAIR_TEST_ZENODO_TOKEN: "production-fixture",
    }),
  ).toThrow("CODEFAIR_TEST_SANDBOX_ZENODO_TOKEN");
});

test.each([
  "https://zenodo.org/api/records",
  "https://zenodo-download.cern.ch/86/f7/2a00-85ff-4740-90b0-9d5d29366128/data",
  "https://zenodo-download-test.cern.ch/86/f7/2a00-85ff-4740-90b0-9d5d29366128/data",
  "https://sandbox.zenodo.org.attacker.invalid/api/records",
  "http://sandbox.zenodo.org/api/records",
  "https://sandbox.zenodo.org:8443/api/records",
  "https://user:password@sandbox.zenodo.org/api/records",
  "https://api.github.com/repos/AI-READI/fairhub-pipeline/releases",
  "https://api.github.com/repos/fixture-owner/codefair-release-repro-test-OTHER/releases",
  "https://uploads.github.com/repos/AI-READI/fairhub-pipeline/releases/42/assets",
])("live-test transport refuses %s", (url) => {
  expect(() =>
    assertLiveDestination(url, env.CODEFAIR_TEST_GITHUB_REPOSITORY, "POST"),
  ).toThrow();
});

test("live-test transport allows only the configured fixture and Zenodo sandbox", () => {
  expect(() =>
    assertLiveDestination(
      "https://sandbox.zenodo.org/api/records",
      env.CODEFAIR_TEST_GITHUB_REPOSITORY,
      "POST",
    ),
  ).not.toThrow();
  expect(() =>
    assertLiveDestination(
      `https://api.github.com/repos/${env.CODEFAIR_TEST_GITHUB_REPOSITORY}/releases`,
      env.CODEFAIR_TEST_GITHUB_REPOSITORY,
      "POST",
    ),
  ).not.toThrow();
});

test("sandbox CERN downloads are allowed only as reads of file objects", () => {
  expect(() =>
    assertLiveDestination(
      "https://zenodo-download-test.cern.ch/86/f7/2a00-85ff-4740-90b0-9d5d29366128/data",
      env.CODEFAIR_TEST_GITHUB_REPOSITORY,
      "GET",
    ),
  ).not.toThrow();
  expect(() =>
    assertLiveDestination(
      "https://zenodo-download-test.cern.ch/anything-else",
      env.CODEFAIR_TEST_GITHUB_REPOSITORY,
      "GET",
    ),
  ).toThrow();
});
