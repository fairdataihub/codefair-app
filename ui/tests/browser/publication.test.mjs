import { createServer } from "node:http";
import { readFile, mkdir } from "node:fs/promises";
import { resolve, relative, extname, isAbsolute } from "node:path";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  jest,
  test,
} from "@jest/globals";
import { chromium } from "playwright";
import {
  count,
  db,
  options,
  reset,
  run,
  userId,
  world,
} from "../publication/service-harness.mjs";
import { json } from "../publication/http.mjs";

// Authentication and storage are isolated fixtures. Run the actual POST route,
// publication service and RDM client over HTTP to the unchanged browser page.
jest.unstable_mockModule("~/server/utils/maintenance", () => ({
  assertZenodoNotOff: () => {
    throw new Error("New Zenodo publications are paused");
  },
}));
const globals = [
  "defineEventHandler",
  "protectRoute",
  "readBody",
  "createError",
  "repoWritePermissions",
  "prisma",
  "setResponseHeaders",
];
const previous = Object.fromEntries(
  globals.map((name) => [name, globalThis[name]]),
);
Object.assign(globalThis, {
  createError: (details) =>
    Object.assign(new Error(details.statusMessage), details),
  defineEventHandler: (handler) => handler,
  prisma: {
    ...db,
    installation: {
      findFirst: () =>
        Promise.resolve({
          id: options.repositoryId,
          installation_id: options.installationId,
        }),
    },
  },
  protectRoute() {},
  readBody: (event) => event.fixtureBody,
  repoWritePermissions: async () => {},
  setResponseHeaders: (event, headers) => {
    for (const [key, value] of Object.entries(headers))
      event.node.res.setHeader(key, value);
  },
});
const { default: publish } =
  await import("../../server/api/[owner]/[repo]/release/zenodo/index.post.ts");

const bundle = process.env.CODEFAIR_BROWSER_BUILD_DIR;
if (!bundle)
  throw new Error(
    "Run yarn test:publication:browser to build the real page first",
  );
const artifacts = resolve("test-results/publication-browser");
const api = "/api/fixture-owner/fixture-repository/release/zenodo";
const doi = "10.5072/zenodo.123";
let browser, server, origin, context, page;
let problems, posted;

function details() {
  return {
    githubReleases: [
      {
        id: 42,
        name: "Fixture release",
        draft: !world.ghPublished,
        htmlUrl:
          "https://github.com/fixture-owner/fixture-repository/releases/42",
      },
    ],
    githubTags: [{ name: "v1.0.0", released: !!world.ghPublished }],
    haveValidZenodoToken: false,
    lastPublishedZenodoDoi: world.row.last_published_zenodo_doi,
    lastSelectedGithubRelease: world.row.github_release_id,
    lastSelectedGithubReleaseTitle: "Fixture release",
    lastSelectedGithubTag: world.row.github_tag_name,
    lastSelectedUser: "fixture-user",
    license: { id: "MIT", status: "valid" },
    zenodoDepositions: [],
    zenodoEndpoint: "https://sandbox.zenodo.test",
    zenodoMetadata: { accessRight: "open", version: "1.0.0" },
    zenodoOAuthSignIn: false,
    zenodoTokenMessage: "Fixture connection is unavailable",
    zenodoTokenSignIn: false,
    zenodoTokenType: null,
    zenodoUnreachable: true,
    zenodoWorkflowStatus: world.row.status,
  };
}

async function serve(req, res) {
  try {
    const url = new URL(req.url, origin);
    if (url.pathname === "/favicon.ico") {
      res.statusCode = 204;
      return res.end();
    }
    if (url.pathname === api && req.method === "GET") {
      res.setHeader("Content-Type", "application/json");
      return res.end(JSON.stringify(details()));
    }
    if (url.pathname === api && req.method === "POST") {
      let body = "";
      for await (const chunk of req) {
        body += chunk;
        if (body.length > 8192) throw new Error("Fixture request too large");
      }
      const selection = JSON.parse(body);
      posted.push(selection);
      return await publish({
        context: {
          params: { owner: options.owner, repo: options.repo },
          user: { id: userId, access_token: options.userAccessToken },
        },
        fixtureBody: selection,
        node: { req, res },
      });
    }
    if (
      url.pathname === "/api/fixture-owner/fixture-repository/release/github/42"
    ) {
      res.setHeader("Content-Type", "application/json");
      return res.end(
        JSON.stringify({
          draft: !world.ghPublished,
          htmlUrl:
            "https://github.com/fixture-owner/fixture-repository/releases/42",
        }),
      );
    }
    if (url.pathname === "/api/badge/fixture-owner/fixture-repository") {
      res.setHeader("Content-Type", "image/svg+xml");
      return res.end('<svg xmlns="http://www.w3.org/2000/svg"/>');
    }
    if (req.method !== "GET" || url.pathname.startsWith("/api/"))
      throw new Error(
        `Unexpected fixture route: ${req.method} ${url.pathname}`,
      );
    const file = resolve(
      bundle,
      url.pathname === "/" ? "index.html" : `.${url.pathname}`,
    );
    const within = relative(bundle, file);
    if (within.startsWith("..") || isAbsolute(within))
      throw new Error("Fixture asset outside bundle");
    res.setHeader(
      "Content-Type",
      { ".css": "text/css", ".html": "text/html", ".js": "text/javascript" }[
        extname(file)
      ] ?? "application/octet-stream",
    );
    res.end(await readFile(file));
  } catch (error) {
    if (!error.statusCode) problems.push(String(error));
    if (!res.headersSent) {
      res.statusCode = error.statusCode ?? 500;
      res.setHeader("Content-Type", "application/json");
      res.end(
        JSON.stringify({ statusMessage: error.statusMessage ?? error.message }),
      );
    } else if (!res.writableEnded) res.end();
  }
}

beforeAll(async () => {
  await mkdir(artifacts, { recursive: true });
  browser = await chromium.launch({ headless: true });
  server = createServer((req, res) => {
    serve(req, res).catch((error) => {
      problems.push(error.message);
      res.destroy(error);
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${server.address().port}`;
});

beforeEach(async () => {
  context = undefined;
  page = undefined;
  reset();
  problems = [];
  posted = [];
  // Establish the partial checkpoint by running the real publication service.
  world.ghFailure = {
    message: "Controlled GitHub publication refusal",
    status: 403,
  };
  expect((await run()).success).toBe(false);
  expect(world.row.status).toBe("zenodo-published");
  world.token = null;
  world.intercept = (url) =>
    url.hostname === "api.github.com" && url.pathname.endsWith("/releases")
      ? json([])
      : undefined;
  context = await browser.newContext({
    serviceWorkers: "block",
    viewport: { height: 900, width: 1280 },
  });
  await context.tracing.start({ screenshots: true, snapshots: true });
  await context.route("**/*", (route) => {
    if (new URL(route.request().url()).origin === origin)
      return route.continue();
    problems.push(
      `Unexpected browser network request: ${route.request().url()}`,
    );
    return route.abort();
  });
  page = await context.newPage();
  page.setDefaultTimeout(10_000);
  page.on("pageerror", (error) => problems.push(error.message));
  await page.goto(origin);
  await page.getByTestId("finish-github-release").waitFor();
});

afterEach(async () => {
  const name = expect
    .getState()
    .currentTestName.replace(/[^a-z0-9]+/gi, "-")
    .toLowerCase();
  try {
    if (page && !page.isClosed())
      await page.screenshot({
        animations: "disabled",
        fullPage: true,
        path: resolve(artifacts, `${name}.png`),
      });
    if (context)
      await context.tracing.stop({ path: resolve(artifacts, `${name}.zip`) });
  } finally {
    await context?.close();
  }
  expect(problems).toEqual([]);
});

afterAll(async () => {
  await browser?.close();
  if (server) await new Promise((resolve) => server.close(resolve));
  for (const name of globals) {
    if (previous[name] === undefined) delete globalThis[name];
    else globalThis[name] = previous[name];
  }
});

async function complete() {
  await page
    .locator("h2")
    .filter({ hasText: "Zenodo publish success" })
    .waitFor();
  const modal = page.locator(".n-modal").filter({
    has: page.getByRole("heading", {
      name: "Zenodo publish success",
      exact: true,
    }),
  });
  expect(
    await modal
      .getByRole("link", { name: "View Zenodo Deposition", exact: true })
      .getAttribute("href"),
  ).toBe(`https://sandbox.zenodo.org/doi/${doi}`);
  expect(world.row.status).toBe("published");
  expect(world.row.last_published_zenodo_doi).toBe(doi);
  expect(world.records.size).toBe(1);
  expect(count("POST", "/records")).toBe(1);
  expect(count("POST", "/draft/actions/publish")).toBe(1);
  expect(world.row.publish_lock_at).toBeNull();
  expect(
    posted.every(
      (body) =>
        body.release === "42" && body.tag === "v1.0.0" && body.publish === true,
    ),
  ).toBe(true);
}

test("partial failure keeps the published record visible and retry reuses its DOI", async () => {
  await page.getByTestId("finish-github-release").click();
  await page
    .locator("h2")
    .filter({ hasText: "GitHub release needs attention" })
    .waitFor();
  const modal = page.locator(".n-modal").filter({
    has: page
      .locator("h2")
      .filter({ hasText: "GitHub release needs attention" }),
  });
  const record = modal.getByRole("link", {
    name: "View published Zenodo record",
    exact: true,
  });
  expect(await record.isVisible()).toBe(true);
  expect(await record.getAttribute("href")).toBe(
    "https://sandbox.zenodo.test/records/123",
  );
  expect(
    await modal
      .getByText("Publish Zenodo record", { exact: true })
      .getAttribute("class"),
  ).toContain("text-gray-700");
  expect(
    await modal
      .getByText("Publish GitHub release", { exact: true })
      .getAttribute("class"),
  ).toContain("text-red-600");
  await page.screenshot({
    animations: "disabled",
    fullPage: true,
    path: resolve(artifacts, "partial-failure.png"),
  });
  expect(world.row.status).toBe("zenodo-published");
  world.ghFailure = null;
  await modal
    .getByRole("button", { name: "Retry GitHub release", exact: true })
    .click();
  await complete();
  expect(posted).toHaveLength(2);
});

test("saved recovery survives reload while Zenodo is disconnected and paused", async () => {
  await page.reload();
  const recovery = page.getByTestId("github-release-recovery");
  await recovery.waitFor();
  expect(
    await recovery
      .getByRole("link", { name: "View published Zenodo record", exact: true })
      .getAttribute("href"),
  ).toBe(`https://sandbox.zenodo.org/doi/${doi}`);
  const requestsBefore = world.requests.length;
  world.ghFailure = null;
  await recovery
    .getByRole("button", { name: "Finish GitHub release", exact: true })
    .click();
  await complete();
  expect(
    world.requests
      .slice(requestsBefore)
      .every((request) => new URL(request.url).hostname === "api.github.com"),
  ).toBe(true);
  await page.reload();
  await page
    .getByRole("heading", { name: "FAIR Software Release", exact: true })
    .waitFor();
  expect(await page.getByTestId("github-release-recovery").count()).toBe(0);
});

test("manual GitHub publication is reconciled without another release write", async () => {
  world.ghPublished = true;
  await page.reload();
  const writes = count("PATCH", "/releases/42");
  await page.getByTestId("finish-github-release").click();
  await complete();
  expect(count("PATCH", "/releases/42")).toBe(writes);
});

test("a changed published GitHub tag is shown as an error and leaves the checkpoint intact", async () => {
  world.ghPublished = true;
  world.ghTag = "v2.0.0";
  const writes = count("PATCH", "/releases/42");
  await page.getByTestId("finish-github-release").click();
  await page
    .getByText(
      "The GitHub release tag changed after Zenodo was published. Restore the original tag on GitHub before retrying this release.",
      { exact: true },
    )
    .waitFor();
  expect(world.row.status).toBe("zenodo-published");
  expect(world.row.last_published_zenodo_doi).toBe(doi);
  expect(count("PATCH", "/releases/42")).toBe(writes);
  expect(world.records.size).toBe(1);
  expect(
    await page
      .locator("h2")
      .filter({ hasText: "Zenodo publish success" })
      .count(),
  ).toBe(0);
});
