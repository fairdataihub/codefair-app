import { jest } from "@jest/globals";
import { json, readBody } from "./http.mjs";

export const base = "https://sandbox.zenodo.test/api";
export const userId = "publication-test-user";
export const options = {
  installationId: 7,
  metadata: { accessRight: "open", version: "1.0.0" },
  mode: "new",
  owner: "fixture-owner",
  release: "42",
  repo: "fixture-repository",
  repositoryId: 10,
  tag: "v1.0.0",
  userAccessToken: "fixture-github-token",
  userId,
};

export let world;

const db = {
  licenseRequest: { findFirst: jest.fn(async () => ({ license_id: "MIT" })) },
  zenodoDeposition: {
    create: jest.fn(async ({ data }) => {
      world.row = { ...data };
      return world.row;
    }),
    findFirst: jest.fn(async () => world.row && { ...world.row }),
    update: jest.fn(async ({ data }) => {
      if (world.failCheckpoint && world.failCheckpoint === data.status)
        throw new Error("Checkpoint storage unavailable");
      Object.assign(world.row, data);
      return { ...world.row };
    }),
    updateMany: jest.fn(async ({ data, where }) => {
      const row = world.row;
      if (
        !row ||
        (where.OR &&
          row.publish_lock_at &&
          row.publish_lock_at >= where.OR[1].publish_lock_at.lt)
      )
        return { count: 0 };
      Object.assign(row, data);
      return { count: 1 };
    }),
  },
  zenodoToken: {
    delete: jest.fn(async () => {
      world.token = null;
    }),
    findFirst: jest.fn(async () => world.token && { ...world.token }),
    updateMany: jest.fn(async ({ data }) => {
      if (world.token?.token_type !== "oauth") return { count: 0 };
      Object.assign(world.token, data);
      return { count: 1 };
    }),
    upsert: jest.fn(async ({ create, update }) => {
      world.token = world.token ? { ...world.token, ...update } : create;
    }),
  },
};

jest.unstable_mockModule("~/server/utils/prisma", () => ({ default: db }));
jest.unstable_mockModule("~/server/services/providers/github", () => ({
  GitHubRepositoryProvider: class {
    static async create() {
      return world.provider;
    }
  },
}));
jest.unstable_mockModule("~/server/services/dashboard/manager", () => ({
  refreshDashboardFromDb: jest.fn(async () => {
    world.dashboardRefreshes++;
  }),
}));
jest.unstable_mockModule("~/server/utils/logwatch", () => ({
  logwatch: Object.fromEntries(
    ["info", "warn", "error"].map((level) => [
      level,
      jest.fn((entry) => world.logs.push({ level, ...entry })),
    ]),
  ),
}));

// Import the real orchestrator and real RDM client. Only persistence, repository
// commits and dashboard rendering are replaced. HTTP is handled below.
export const service = await import("../../server/services/archival/zenodo.ts");
export const crypto = await import("../../server/utils/tokenCrypto.ts");

export function reset() {
  process.env.ZENODO_API_ENDPOINT = base;
  process.env.ZENODO_ENDPOINT = "https://sandbox.zenodo.test";
  process.env.TOKEN_ENCRYPTION_KEY = Buffer.alloc(32, 9).toString("base64");
  process.env.ZENODO_UPLOAD_CONCURRENCY = "2";
  const codemeta = {
    name: "Publication fixture",
    description: "A test software release.",
    license: "https://spdx.org/licenses/MIT",
    author: [{ givenName: "Test", familyName: "Maintainer" }],
  };
  world = {
    assetBytes: Buffer.from("Supplementary release file\n"),
    commits: [],
    dashboardRefreshes: 0,
    events: [],
    files: new Map([
      ["codemeta.json", JSON.stringify(codemeta)],
      ["CITATION.cff", "cff-version: 1.2.0\ntitle: Publication fixture\n"],
    ]),
    ghPublished: false,
    logs: [],
    nextRecordId: 123,
    records: new Map(),
    requests: [],
    row: {
      repository_id: options.repositoryId,
      github_release_id: 42,
      github_tag_name: "v1.0.0",
      status: "draft",
      draft_zenodo_id: null,
      draft_target_zenodo_id: null,
      publish_lock_at: null,
    },
    token: {
      token: "fixture-zenodo-token",
      token_type: "personal",
      expires_at: null,
      refresh_token: null,
    },
    zipBytes: Buffer.from("PK\x03\x04source archive fixture\x00\xff"),
  };
  world.provider = {
    commitFile: jest.fn(async (_owner, _repo, data) => {
      if (world.failCommit) throw new Error("Repository commit refused");
      world.commits.push(data);
      world.files.set(
        data.path,
        Buffer.from(data.content, "base64").toString("utf8"),
      );
    }),
    getFileContent: jest.fn(async (_owner, _repo, path) =>
      world.files.has(path)
        ? { content: world.files.get(path), sha: "fixture-sha" }
        : null,
    ),
    getRepoInfo: jest.fn(async () => ({ defaultBranch: "main" })),
  };
  globalThis.fetch.mockImplementation(route);
  return world;
}

export function publishedCheckpoint() {
  Object.assign(world.row, {
    status: "zenodo-published",
    zenodo_id: 123,
    last_published_zenodo_doi: "10.5072/zenodo.123",
    draft_zenodo_id: null,
  });
}

export function run(overrides = {}) {
  return service.beginZenodoPublication(
    { ...options, ...overrides },
    (event) => {
      world.events.push(structuredClone(event));
    },
  );
}

export function count(method, suffix) {
  return world.requests.filter(
    (r) => r.method === method && r.url.endsWith(suffix),
  ).length;
}

export async function route(input, init = {}) {
  const url = new URL(input);
  const method = init.method ?? "GET";
  const request = { body: init.body, method, url: url.href };
  world.requests.push(request);
  init.signal?.throwIfAborted();
  const injected = await world.intercept?.(url, init);
  if (injected) return injected;
  if (url.hostname === "api.github.com") {
    const path = url.pathname;
    if (path.endsWith("/zipball")) return new Response(world.zipBytes);
    if (path.endsWith("/releases/42/assets"))
      return json([
        {
          id: 17,
          name: world.assetName ?? "supplement.txt",
          size: world.assetBytes.length,
          url: "https://api.github.com/releases/assets/17",
        },
      ]);
    if (path.endsWith("/releases/assets/17"))
      return new Response(world.assetBytes);
    if (path.endsWith("/releases/42")) {
      if (method === "PATCH") {
        if (world.ghFailure)
          return json(
            { message: world.ghFailure.message },
            world.ghFailure.status,
            world.ghFailure.headers,
          );
        world.ghPublished = true;
        if (world.loseGitHubResponse)
          throw new TypeError("fetch failed after GitHub published");
      }
      return json({
        draft: !world.ghPublished,
        tag_name: world.ghTag ?? "v1.0.0",
      });
    }
    if (path === "/repos/fixture-owner/fixture-repository")
      return json({ default_branch: "main" });
  }
  if (url.origin === "https://sandbox.zenodo.test") {
    if (url.pathname === "/oauth/token")
      return world.refreshResponse
        ? world.refreshResponse()
        : json({
            access_token: "rotated-access-token",
            refresh_token: "rotated-refresh-token",
            expires_in: 3600,
          });
    if (url.pathname === "/api/user/records") {
      if (world.tokenFailure) return world.tokenFailure();
      return json({ hits: { total: 0, hits: [] } });
    }
    if (url.pathname === "/api/records" && method === "POST") {
      const id = world.nextRecordId++;
      const record = {
        id: String(id),
        ...JSON.parse(init.body),
        is_published: false,
        files: new Map(),
      };
      world.records.set(id, record);
      return json(publicRecord(record));
    }
    const match = url.pathname.match(/^\/api\/records\/(\d+)(.*)$/);
    if (match) {
      const id = Number(match[1]);
      const suffix = match[2];
      const record = world.records.get(id);
      if (!record) return json({}, 404);
      if (!suffix)
        return record.is_published ? json(publicRecord(record)) : json({}, 404);
      if (suffix === "/versions/latest") return json(publicRecord(record));
      if (suffix === "/versions" && method === "POST") {
        const next = {
          ...record,
          id: String(world.nextRecordId++),
          is_published: false,
          files: new Map(),
        };
        world.records.set(Number(next.id), next);
        return json(publicRecord(next));
      }
      if (suffix === "/draft") {
        if (record.is_published) return json({}, 404);
        if (method === "DELETE") {
          world.records.delete(id);
          return json({});
        }
        if (method === "PUT") {
          const metadata = JSON.parse(init.body);
          delete metadata.files;
          Object.assign(record, metadata);
        }
        return json(publicRecord(record));
      }
      if (suffix === "/draft/pids/doi") {
        record.pids = { doi: { identifier: `10.5072/zenodo.${id}` } };
        return json(publicRecord(record));
      }
      if (suffix === "/draft/actions/publish") {
        if (world.zenodoPublishFailure)
          return json(
            { message: "Publication refused" },
            world.zenodoPublishFailure,
          );
        if (
          !record.files.size ||
          [...record.files.values()].some((f) => !f.committed)
        )
          return json({ message: "Files not committed" }, 400);
        record.is_published = true;
        if (world.loseZenodoResponse)
          throw new TypeError("fetch failed after Zenodo published");
        return json(publicRecord(record));
      }
      if (suffix === "/draft/files") {
        if (method === "POST") {
          const key = JSON.parse(init.body)[0].key;
          record.files.set(key, { bytes: null, committed: false });
          const path = `${base}/records/${id}/draft/files/${encodeURIComponent(key)}`;
          return json({
            entries: [
              {
                key,
                links: { content: `${path}/content`, commit: `${path}/commit` },
              },
            ],
          });
        }
        return json({
          entries: [...record.files.keys()].map((key) => ({ key })),
        });
      }
      const file = suffix.match(
        /^\/draft\/files\/([^/]+)(\/content|\/commit)?$/,
      );
      if (file) {
        const key = decodeURIComponent(file[1]);
        if (method === "DELETE") {
          record.files.delete(key);
          return json({});
        }
        const entry = record.files.get(key);
        if (file[2] === "/content") entry.bytes = await readBody(init.body);
        if (file[2] === "/commit") entry.committed = true;
        return json({});
      }
    }
  }
  throw new Error(`Unexpected request: ${method} ${url.origin}${url.pathname}`);
}

function publicRecord(record) {
  return {
    ...record,
    files: undefined,
    links: { self_html: `https://sandbox.zenodo.test/records/${record.id}` },
  };
}

export { db };
