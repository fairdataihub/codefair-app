import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { afterAll, expect, jest, test } from "@jest/globals";
import { Octokit } from "octokit";
import { GitHubRepositoryProvider } from "../../server/services/providers/github.ts";
import {
  extractConceptDoi,
  extractRecordDoi,
} from "../../server/services/archival/zenodo-rdm.ts";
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
    const digest = createHash("sha256");
    const transfer = { bytes: 0, hash: null };
    uploads.set(decodeURIComponent(url.pathname.split("/").at(-2)), transfer);
    // Hash in the outgoing stream so verification follows network backpressure.
    // A second tee reader can consume ahead and buffer the complete upload.
    init = {
      ...init,
      body: init.body.pipeThrough(
        new TransformStream({
          transform(chunk, controller) {
            digest.update(chunk);
            transfer.bytes += chunk.byteLength;
            controller.enqueue(chunk);
          },
          flush() {
            transfer.hash = digest.digest("hex");
          },
        }),
      ),
    };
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

async function publishedRecord(id) {
  const response = await guardedFetch(
    `https://sandbox.zenodo.org/api/records/${id}`,
    {
      headers: {
        Accept: "application/vnd.inveniordm.v1+json",
        Authorization: `Bearer ${config.zenodoToken}`,
      },
    },
  );
  expect(response.ok).toBe(true);
  return response.json();
}

function recordSnapshot(record) {
  const files = Array.isArray(record.files)
    ? record.files
    : Object.values(record.files?.entries ?? {});
  return {
    doi: extractRecordDoi(record),
    conceptDoi: extractConceptDoi(record),
    metadata: record.metadata,
    files: files
      .map(({ key, checksum, size }) => ({ key, checksum, size }))
      .sort((a, b) => a.key.localeCompare(b.key)),
  };
}

async function verifyFiles(id, expected, assetName, bytes) {
  const checksums = {};
  expect(expected.size).toBe(2);
  for (const [key, transfer] of expected) {
    expect(typeof transfer.hash).toBe("string");
    const response = await guardedFetch(
      `https://sandbox.zenodo.org/api/records/${id}/files/${encodeURIComponent(key)}/content`,
      { headers: { Authorization: `Bearer ${config.zenodoToken}` } },
    );
    expect(response.ok).toBe(true);
    const downloaded = Buffer.from(await response.arrayBuffer());
    expect(downloaded.length).toBe(transfer.bytes);
    const actual = createHash("sha256").update(downloaded).digest("hex");
    expect(actual).toBe(transfer.hash);
    checksums[key] = actual;
  }
  expect(checksums[assetName]).toBe(
    createHash("sha256").update(bytes).digest("hex"),
  );
  return checksums;
}

async function attachFixtureAsset(release, name, bytes) {
  const assetUrl = release.upload_url.replace(/\{.*$/, "");
  const uploaded = await guardedFetch(
    `${assetUrl}?name=${encodeURIComponent(name)}`,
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
}

afterAll(async () => {
  // Result artifacts contain identifiers, checksums and operation counts only.
  summary.latestUploadChecksums = Object.fromEntries(
    [...uploads].map(([key, transfer]) => [key, transfer.hash]),
  );
  const directory = new URL("../../test-results/", import.meta.url);
  await mkdir(directory, { recursive: true });
  await writeFile(
    new URL("publication-sandbox.json", directory),
    JSON.stringify(summary, null, 2),
  );
  jest.restoreAllMocks();
});

test("sandbox publication recovers once, then creates a distinct version without changing the first", async () => {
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
  await attachFixtureAsset(release, "generated-binary-fixture.bin", bytes);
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
  const originalUploads = new Map(uploads);
  summary.checksums = await verifyFiles(
    id,
    originalUploads,
    "generated-binary-fixture.bin",
    bytes,
  );
  const original = recordSnapshot(await publishedRecord(id));
  expect(original.doi).toBe(doi);
  expect(original.conceptDoi).toBeTruthy();
  expect(original.metadata.version).toBe("1.0.0");
  summary.conceptDoi = original.conceptDoi;

  const nextTag = `${tag}-v2`;
  const { data: nextRelease } = await octokit.request(
    "POST /repos/{owner}/{repo}/releases",
    {
      owner,
      repo,
      name: nextTag,
      tag_name: nextTag,
      target_commitish: metadata.default_branch,
      draft: true,
      body: "Disposable Codefair existing-record version test.",
    },
  );
  summary.nextVersion = { githubReleaseId: nextRelease.id, tag: nextTag };
  const nextBytes = Buffer.from(
    Array.from({ length: 256 * 1024 }, (_, i) => (i + 17) % 239),
  );
  await attachFixtureAsset(
    nextRelease,
    "generated-version-fixture.bin",
    nextBytes,
  );
  const nextOptions = {
    ...opts,
    mode: "existing",
    depositionId: id,
    metadata: { accessRight: "open", version: "2.0.0" },
    release: String(nextRelease.id),
    tag: nextTag,
  };
  await fixture.service.saveZenodoReleaseSelection({
    ...nextOptions,
    useExistingDeposition: true,
  });
  uploads.clear();
  const nextResult = await fixture.service.beginZenodoPublication(nextOptions);
  summary.nextVersion.success = nextResult.success;
  summary.nextVersion.error = redact(nextResult.error);
  expect({
    success: nextResult.success,
    error: redact(nextResult.error),
  }).toMatchObject({ success: true });
  const nextId = fixture.world.row.zenodo_id;
  summary.nextVersion.zenodoRecordId = nextId;
  summary.nextVersion.doi = nextResult.data.doi;
  expect(nextId).not.toBe(id);
  expect(nextResult.data.doi).not.toBe(doi);
  const nextRecord = recordSnapshot(await publishedRecord(nextId));
  expect(nextRecord.conceptDoi).toBe(original.conceptDoi);
  expect(nextRecord.metadata.version).toBe("2.0.0");
  summary.nextVersion.checksums = await verifyFiles(
    nextId,
    uploads,
    "generated-version-fixture.bin",
    nextBytes,
  );
  expect(recordSnapshot(await publishedRecord(id))).toEqual(original);
  expect(
    await verifyFiles(
      id,
      originalUploads,
      "generated-binary-fixture.bin",
      bytes,
    ),
  ).toEqual(summary.checksums);
  expect(
    (await fixture.service.beginZenodoPublication(nextOptions)).success,
  ).toBe(true);
  summary.recordCreations = requests.filter(
    (r) => r.method === "POST" && r.path === "/api/records",
  ).length;
  summary.versionCreations = requests.filter(
    (r) =>
      r.method === "POST" && /^\/api\/records\/\d+\/versions$/.test(r.path),
  ).length;
  expect(summary.recordCreations).toBe(1);
  expect(summary.versionCreations).toBe(1);
  summary.originalVersionUnchanged = true;
  summary.completedAt = new Date().toISOString();
});
