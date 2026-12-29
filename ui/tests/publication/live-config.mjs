export function liveConfig(env) {
  if (env.CODEFAIR_RUN_LIVE_PUBLICATION_TESTS !== "1") {
    throw new Error(
      "Set CODEFAIR_RUN_LIVE_PUBLICATION_TESTS=1 to allow disposable sandbox writes",
    );
  }
  const repository = env.CODEFAIR_TEST_GITHUB_REPOSITORY ?? "";
  if (
    !/^[A-Za-z0-9_.-]+\/codefair-(release-repro|publication-tests)-[A-Za-z0-9_.-]+$/.test(
      repository,
    )
  ) {
    throw new Error(
      "The live test requires an explicitly named codefair-release-repro-* or codefair-publication-tests-* repository",
    );
  }
  for (const name of [
    "CODEFAIR_TEST_GITHUB_TOKEN",
    "CODEFAIR_TEST_SANDBOX_ZENODO_TOKEN",
  ]) {
    if (!env[name]?.trim()) throw new Error(`Missing ${name}`);
  }
  return {
    githubToken: env.CODEFAIR_TEST_GITHUB_TOKEN.trim(),
    repository,
    zenodoToken: env.CODEFAIR_TEST_SANDBOX_ZENODO_TOKEN.trim(),
  };
}

export function assertLiveDestination(input, repository, method = "GET") {
  const url = new URL(input);
  if (url.protocol !== "https:" || url.username || url.password || url.port)
    throw new Error("Unsafe live-test URL");
  if (url.hostname === "sandbox.zenodo.org" && url.pathname.startsWith("/api/"))
    return;
  const prefix = `/repos/${repository}/`;
  if (
    url.hostname === "api.github.com" &&
    ((method === "GET" && url.pathname === "/user") ||
      url.pathname === prefix.slice(0, -1) ||
      url.pathname.startsWith(prefix))
  )
    return;
  if (
    url.hostname === "uploads.github.com" &&
    url.pathname.startsWith(prefix) &&
    /\/releases\/\d+\/assets$/.test(url.pathname)
  )
    return;
  if (
    method === "GET" &&
    ((url.hostname === "zenodo-download-test.cern.ch" &&
      /^\/[a-f0-9]{2}\/[a-f0-9]{2}\/[a-f0-9-]+\/data$/.test(url.pathname)) ||
      url.hostname === "codeload.github.com" ||
      url.hostname.endsWith(".githubusercontent.com"))
  )
    return;
  throw new Error(
    "Live request refused: destination is outside the sandbox and disposable repository",
  );
}
