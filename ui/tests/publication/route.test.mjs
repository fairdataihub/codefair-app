import { EventEmitter } from "node:events";
import {
  afterAll,
  beforeEach,
  describe,
  expect,
  jest,
  test,
} from "@jest/globals";
import { json } from "./http.mjs";

const begin = jest.fn();
const releaseLock = jest.fn();
const claim = jest.fn();
const running = jest.fn();
const save = jest.fn();
const validate = jest.fn();
const maintenance = jest.fn();
jest.unstable_mockModule("~/server/services/archival/zenodo", () => ({
  beginZenodoPublication: begin,
  claimPublicationLock: claim,
  isPublicationRunning: running,
  saveZenodoReleaseSelection: save,
  validateZenodoToken: validate,
}));
jest.unstable_mockModule("~/server/utils/maintenance", () => ({
  assertZenodoNotOff: maintenance,
}));

const names = [
  "defineEventHandler",
  "protectRoute",
  "readBody",
  "createError",
  "repoWritePermissions",
  "prisma",
  "setResponseHeaders",
];
const previous = Object.fromEntries(
  names.map((name) => [name, globalThis[name]]),
);
let body;
let checkpoint;
let event;
let frames;
Object.assign(globalThis, {
  createError: (options) =>
    Object.assign(new Error(options.statusMessage), options),
  defineEventHandler: (handler) => handler,
  prisma: {
    installation: { findFirst: async () => ({ id: 10, installation_id: 7 }) },
    zenodoDeposition: { findFirst: async () => checkpoint },
  },
  protectRoute: jest.fn(),
  readBody: async () => body,
  repoWritePermissions: jest.fn(),
  setResponseHeaders: jest.fn(),
});
const { default: handler } =
  await import("../../server/api/[owner]/[repo]/release/zenodo/index.post.ts");

beforeEach(() => {
  body = {
    metadata: { accessRight: "open", version: "1.0.0" },
    publish: true,
    release: "42",
    tag: "v1.0.0",
    useExistingDeposition: false,
    zenodoDepositionId: "",
  };
  checkpoint = {
    status: "draft",
    github_release_id: 42,
    github_tag_name: "v1.0.0",
  };
  frames = [];
  const res = new EventEmitter();
  res.writableEnded = false;
  res.write = (frame) => frames.push(frame);
  res.end = jest.fn(() => {
    res.writableEnded = true;
  });
  event = {
    context: {
      params: { owner: "fixture-owner", repo: "fixture" },
      user: { id: "fixture-user", access_token: "fixture-token" },
    },
    node: { res },
  };
  begin.mockImplementation(async (_options, onProgress) => {
    await onProgress({
      step: "publish",
      status: "completed",
      message: "Published",
      data: { doi: "10.5072/zenodo.123" },
    });
    return { success: true, data: { doi: "10.5072/zenodo.123" } };
  });
  claim.mockResolvedValue(releaseLock);
  running.mockResolvedValue(false);
  save.mockResolvedValue({});
  validate.mockResolvedValue({ valid: true });
  maintenance.mockResolvedValue(undefined);
  globalThis.fetch.mockImplementation(async (url) =>
    url.includes("?per_page")
      ? json([])
      : json({ draft: true, tag_name: "v1.0.0" }),
  );
});

afterAll(() => {
  for (const name of names) {
    if (previous[name] === undefined) delete globalThis[name];
    else globalThis[name] = previous[name];
  }
});

describe("publication request boundaries", () => {
  test.each([
    "",
    "new",
    "-1",
    "not-a-number",
    "123junk",
    "12.5",
    "9007199254740993",
  ])("rejects invalid existing-deposition selection %p", async (id) => {
    body.useExistingDeposition = true;
    body.zenodoDepositionId = id;
    await expect(handler(event)).rejects.toMatchObject({ statusCode: 400 });
    expect(begin).not.toHaveBeenCalled();
  });

  test("a live publication lock blocks all release-form mutations", async () => {
    running.mockResolvedValue(true);
    await expect(handler(event)).rejects.toMatchObject({
      statusCode: 409,
      statusMessage: "publish-in-progress",
    });
    expect(save).not.toHaveBeenCalled();
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  test("an atomic lock loser does not start or save the publication", async () => {
    claim.mockResolvedValue(null);
    await expect(handler(event)).rejects.toMatchObject({ statusCode: 409 });
    expect(save).not.toHaveBeenCalled();
    expect(begin).not.toHaveBeenCalled();
  });

  test("an ordinary already-published release cannot start a new Zenodo publication", async () => {
    globalThis.fetch.mockResolvedValue(
      json({ draft: false, tag_name: "v1.0.0" }),
    );
    await expect(handler(event)).rejects.toMatchObject({
      statusCode: 400,
      statusMessage: "GitHub release is not a draft",
    });
    expect(begin).not.toHaveBeenCalled();
  });

  test("the exact saved partial publication can reconcile a manually published GitHub release", async () => {
    checkpoint.status = "zenodo-published";
    globalThis.fetch.mockImplementation(async (url) =>
      url.includes("?per_page")
        ? json([{ draft: false, tag_name: "v1.0.0" }])
        : json({ draft: false, tag_name: "v1.0.0" }),
    );
    await handler(event);
    expect(begin).toHaveBeenCalledTimes(1);
    expect(releaseLock).toHaveBeenCalledTimes(1);
  });

  test.each(["zenodo-published", "published"])(
    "a matching %s checkpoint finishes without Zenodo access during maintenance",
    async (status) => {
      checkpoint.status = status;
      validate.mockResolvedValue({ valid: false, reason: "unreachable" });
      maintenance.mockRejectedValue(new Error("Zenodo is paused"));
      globalThis.fetch.mockResolvedValue(
        json({ draft: false, tag_name: "v1.0.0" }),
      );
      await handler(event);
      expect(maintenance).not.toHaveBeenCalled();
      expect(validate).not.toHaveBeenCalled();
      expect(begin).toHaveBeenCalledTimes(1);
      expect(frames.join("")).toContain('"step":"complete"');
      expect(releaseLock).toHaveBeenCalledTimes(1);
    },
  );

  test("maintenance still blocks a fresh Zenodo publication", async () => {
    maintenance.mockRejectedValue(
      Object.assign(new Error("Zenodo is paused"), { statusCode: 503 }),
    );
    await expect(handler(event)).rejects.toMatchObject({ statusCode: 503 });
    expect(validate).not.toHaveBeenCalled();
    expect(begin).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
  });

  test("a different release cannot borrow a partial-publication checkpoint", async () => {
    checkpoint.status = "zenodo-published";
    body.release = "43";
    globalThis.fetch.mockResolvedValue(
      json({ draft: false, tag_name: "v1.0.0" }),
    );
    await expect(handler(event)).rejects.toMatchObject({ statusCode: 400 });
    expect(begin).not.toHaveBeenCalled();
  });

  test("GitHub-only recovery does not depend on Zenodo availability", async () => {
    checkpoint.status = "zenodo-published";
    validate.mockResolvedValue({ valid: false, reason: "unreachable" });
    await handler(event);
    expect(validate).not.toHaveBeenCalled();
    expect(begin).toHaveBeenCalledTimes(1);
    expect(releaseLock).toHaveBeenCalledTimes(1);
  });

  test("a manually published release with a renamed tag cannot complete the old checkpoint", async () => {
    checkpoint.status = "zenodo-published";
    globalThis.fetch.mockResolvedValue(
      json({ draft: false, tag_name: "v2.0.0" }),
    );
    await expect(handler(event)).rejects.toMatchObject({
      statusCode: 400,
      statusMessage: "published-release-tag-mismatch",
    });
    expect(begin).not.toHaveBeenCalled();
  });

  test("a Zenodo outage is distinguished from a rejected token", async () => {
    validate.mockResolvedValue({ valid: false, reason: "unreachable" });
    await expect(handler(event)).rejects.toMatchObject({ statusCode: 503 });
    expect(save).not.toHaveBeenCalled();
  });

  test("saving a draft never starts publication or requires publication maintenance to be off", async () => {
    body.publish = false;
    await expect(handler(event)).resolves.toEqual({
      message: "Zenodo details saved",
    });
    expect(begin).not.toHaveBeenCalled();
    expect(maintenance).not.toHaveBeenCalled();
  });

  test("a save failure after claiming the lock releases it", async () => {
    save.mockRejectedValueOnce(new Error("Database unavailable"));
    await expect(handler(event)).rejects.toThrow("Database unavailable");
    expect(releaseLock).toHaveBeenCalledTimes(1);
    expect(begin).not.toHaveBeenCalled();
  });

  test("a workflow exception becomes an SSE error and releases the lock", async () => {
    begin.mockRejectedValueOnce(new Error("Stream failed"));
    await handler(event);
    expect(frames.join("")).toContain('"step":"error"');
    expect(frames.join("")).toContain("Stream failed");
    expect(releaseLock).toHaveBeenCalledTimes(1);
    expect(event.node.res.end).toHaveBeenCalledTimes(1);
  });

  test("browser disconnects do not interrupt remote publication or leak a lock", async () => {
    let completedAfterDisconnect = false;
    begin.mockImplementationOnce(async (_options, onProgress) => {
      event.node.res.emit("close");
      await onProgress({
        step: "publish",
        status: "completed",
        message: "Published",
      });
      await Promise.resolve();
      completedAfterDisconnect = true;
      return { success: true };
    });
    await handler(event);
    expect(begin).toHaveBeenCalledTimes(1);
    expect(completedAfterDisconnect).toBe(true);
    expect(frames).toHaveLength(0);
    expect(releaseLock).toHaveBeenCalledTimes(1);
  });
});
