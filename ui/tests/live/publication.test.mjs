import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { afterAll, expect, jest, test } from "@jest/globals";
import { Octokit } from "octokit";
import { GitHubRepositoryProvider } from "../../server/services/providers/github.ts";
import {
  assertLiveDestination,
  liveConfig,
} from "../publication/live-config.mjs";

const config = liveConfig(process.env);
const actualFetch = globalThis.fetch;
const requests = [];
const uploads = new Map();
const summary = {
  repository: config.repository,
  startedAt: new Date().toISOString(),
};
function redact(message) {
  return String(message ?? "")
    .replaceAll(config.githubToken, "[redacted]")
    .replaceAll(config.zenodoToken, "[redacted]")
    .replace(/https?:\/\/[^\s]+/g, (value) => {
      try {
        const url = new URL(value);
        return url.origin + url.pathname;
      } catch {
        return "[url]";
      }
    });
}
let denyGitHubPublishOnce = true;
let lastWrite = 0;

async function guardedFetch(input, init = {}) {
  const raw =
    typeof input === "string" || input instanceof URL
      ? String(input)
      : input.url;
  const method = init.method ?? "GET";
  assertLiveDestination(raw, config.repository, method);
  const url = new URL(raw);
  requests.push({ method, path: url.pathname, service: url.hostname });
  if (
    denyGitHubPublishOnce &&
    method === "PATCH" &&
    url.hostname === "api.github.com" &&
    /\/releases\/\d+$/.test(url.pathname) &&
    JSON.parse(init.body ?? "{}").draft === false
  ) {
    denyGitHubPublishOnce = false;
    return new Response(
      JSON.stringify({
        message: "Controlled GitHub rejection after real Zenodo publication",
      }),
      {
        status: 403,
        statusText: "Forbidden",
        headers: { "Content-Type": "application/json" },
      },
    );
  }
  if (method !== "GET") {
    const gap = 1500 - (Date.now() - lastWrite);
    if (gap > 0) await new Promise((resolve) => setTimeout(resolve, gap));
    lastWrite = Date.now();
  }
  if (
    url.hostname === "sandbox.zenodo.org" &&
    method === "PUT" &&
    url.pathname.endsWith("/content") &&
    init.body?.tee
  ) {
    const [outgoing, verify] = init.body.tee();
    init = { ...init, body: outgoing };
    const hash = (async () => {
      const digest = createHash("sha256");
      const reader = verify.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        digest.update(value);
      }
      return digest.digest("hex");
    })();
    uploads.set(decodeURIComponent(url.pathname.split("/").at(-2)), hash);
  }
  let current = raw;
  let headers = new Headers(init.headers);
  for (let redirects = 0; redirects < 6; redirects++) {
    const response = await actualFetch(current, {
      ...init,
      headers,
      redirect: "manual",
      signal: init.signal ?? AbortSignal.timeout(90_000),
    });
    if (![301, 302, 303, 307, 308].includes(response.status)) return response;
    const location = response.headers.get("location");
    if (method !== "GET" || !location)
      throw new Error("Unexpected redirect during sandbox write");
    const next = new URL(location, current);
    assertLiveDestination(next, config.repository, "GET");
    if (next.origin !== new URL(current).origin) {
      headers = new Headers(headers);
      headers.delete("Authorization");
    }
    await response.body?.cancel();
    current = next.href;
  }
  throw new Error("Too many sandbox download redirects");
}

const octokit = new Octokit({
  auth: config.githubToken,
  request: { fetch: guardedFetch },
});
const provider = new GitHubRepositoryProvider(octokit);
const [owner, repo] = config.repository.split("/");
const fixture = await import("../publication/service-harness.mjs");

afterAll(async () => {
  // Result artifacts contain identifiers, checksums and operation counts only.
  summary.uploadChecksums = Object.fromEntries(
    await Promise.all(
      [...uploads].map(async ([key, hash]) => [key, await hash]),
    ),
  );
  const directory = new URL("../../test-results/", import.meta.url);
  await mkdir(directory, { recursive: true });
  await writeFile(
    new URL("publication-sandbox.json", directory),
    JSON.stringify(summary, null, 2),
  );
  jest.restoreAllMocks();
});

test("real sandbox files publish once, survive a GitHub rejection and reconcile with the same DOI", async () => {
  jest.spyOn(globalThis, "fetch");
  fixture.reset();
  globalThis.fetch.mockImplementation(guardedFetch);
  process.env.ZENODO_API_ENDPOINT = "https://sandbox.zenodo.org/api";
  process.env.ZENODO_ENDPOINT = "https://sandbox.zenodo.org";
  fixture.world.token = {
    token: config.zenodoToken,
    token_type: "personal",
    refresh_token: null,
    expires_at: null,
  };
  fixture.world.provider = provider;
  const { data: metadata } = await octokit.request(
    "GET /repos/{owner}/{repo}",
    { owner, repo },
  );
  expect(metadata.private).toBe(true);
  expect(metadata.archived).toBe(false);
  const actions = await guardedFetch(
    `https://api.github.com/repos/${config.repository}/actions/permissions`,
    { headers: { Authorization: `Bearer ${config.githubToken}` } },
  );
  expect((await actions.json()).enabled).toBe(false);
  const tag = `sandbox-test-${Date.now()}`;
  const files = {
    "codemeta.json": JSON.stringify(
      {
        name: `Codefair publication integration test ${tag}`,
        description: "Disposable Zenodo sandbox publication fixture.",
        license: "https://spdx.org/licenses/MIT",
        author: [{ givenName: "Codefair", familyName: "Maintainer" }],
      },
      null,
      2,
    ),
    "CITATION.cff":
      "cff-version: 1.2.0\ntitle: Codefair publication integration test\n",
  };
  for (const [path, content] of Object.entries(files)) {
    const existing = await provider.getFileContent(owner, repo, path);
    await provider.commitFile(owner, repo, {
      branch: metadata.default_branch,
      content: Buffer.from(content).toString("base64"),
      message: "test: :test_tube: Prepare sandbox publication metadata",
      path,
      ...(existing && { sha: existing.sha }),
    });
  }
  const { data: release } = await octokit.request(
    "POST /repos/{owner}/{repo}/releases",
    {
      owner,
      repo,
      name: tag,
      tag_name: tag,
      target_commitish: metadata.default_branch,
      draft: true,
      body: "Disposable Codefair publication integration test.",
    },
  );
  summary.githubReleaseId = release.id;
  summary.tag = tag;
  const bytes = Buffer.from(
    Array.from({ length: 256 * 1024 }, (_, i) => i % 251),
  );
  const assetUrl = release.upload_url.replace(/\{.*$/, "");
  const uploaded = await guardedFetch(
    `${assetUrl}?name=generated-binary-fixture.bin`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.githubToken}`,
        "Content-Type": "application/octet-stream",
        "Content-Length": String(bytes.length),
      },
      body: bytes,
    },
  );
  expect(uploaded.status).toBe(201);
  const opts = {
    ...fixture.options,
    owner,
    repo,
    release: String(release.id),
    tag,
    metadata: { accessRight: "open", version: "1.0.0" },
    userAccessToken: config.githubToken,
  };
  Object.assign(fixture.world.row, {
    github_release_id: release.id,
    github_tag_name: tag,
  });
  const first = await fixture.service.beginZenodoPublication(opts);
  summary.firstAttempt = { success: first.success, error: redact(first.error) };
  expect(first.success).toBe(false);
  expect({
    status: fixture.world.row.status,
    error: redact(first.error),
  }).toMatchObject({ status: "zenodo-published" });
  const doi = fixture.world.row.last_published_zenodo_doi;
  const id = fixture.world.row.zenodo_id;
  summary.zenodoRecordId = id;
  summary.doi = doi;
  const second = await fixture.service.beginZenodoPublication(opts);
  expect(second.success).toBe(true);
  expect(second.data.doi).toBe(doi);
  const third = await fixture.service.beginZenodoPublication(opts);
  expect(third.success).toBe(true);
  expect(third.data.doi).toBe(doi);
  summary.firstFailureRecovered = second.success;
  summary.recordCreations = requests.filter(
    (r) => r.method === "POST" && r.path === "/api/records",
  ).length;
  expect(summary.recordCreations).toBe(1);
  const auth = {
    Authorization: `Bearer ${config.zenodoToken}`,
    "User-Agent": "Codefair (+https://codefair.io)",
  };
  const checksums = {};
  for (const [key, expectedHash] of uploads) {
    const response = await guardedFetch(
      `https://sandbox.zenodo.org/api/records/${id}/files/${encodeURIComponent(key)}/content`,
      { headers: auth },
    );
    expect(response.ok).toBe(true);
    const actual = createHash("sha256")
      .update(Buffer.from(await response.arrayBuffer()))
      .digest("hex");
    expect(actual).toBe(await expectedHash);
    checksums[key] = actual;
  }
  expect(checksums["generated-binary-fixture.bin"]).toBe(
    createHash("sha256").update(bytes).digest("hex"),
  );
  expect(Object.keys(checksums)).toHaveLength(2);
  summary.checksums = checksums;
  summary.completedAt = new Date().toISOString();
});
