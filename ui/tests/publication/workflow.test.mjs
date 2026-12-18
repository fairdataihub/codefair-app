import { beforeEach, describe, expect, jest, test } from "@jest/globals";
import { load as yamlLoad } from "js-yaml";
import {
  count,
  crypto,
  db,
  options,
  publishedCheckpoint,
  reset,
  run,
  service,
  userId,
  world,
} from "./service-harness.mjs";
import { json } from "./http.mjs";

beforeEach(reset);

describe("complete publication and recovery", () => {
  test("publishes source and release assets with one DOI in Zenodo and both metadata files", async () => {
    const result = await run();
    expect(result.success).toBe(true);
    expect(world.row.status).toBe("published");
    const record = world.records.get(123);
    expect(record.is_published).toBe(true);
    expect(record.files.get("supplement.txt").bytes).toEqual(world.assetBytes);
    expect(record.files.get("fixture-repository-v1.0.0.zip").bytes).toEqual(
      world.zipBytes,
    );
    expect(JSON.parse(world.files.get("codemeta.json")).identifier).toBe(
      "https://doi.org/10.5072/zenodo.123",
    );
    expect(yamlLoad(world.files.get("CITATION.cff")).doi).toBe(
      "10.5072/zenodo.123",
    );
    expect(
      world.events.filter((e) => e.status === "completed").map((e) => e.step),
    ).toEqual([
      "metadata",
      "deposition",
      "upload_metadata",
      "update_repo",
      "upload_files",
      "publish",
      "publish_github",
    ]);
  });

  test.each([
    [401, "Bad credentials"],
    [403, "Resource not accessible by integration"],
    [403, "You have exceeded a secondary rate limit"],
    [429, "Too many requests"],
    [422, "Repository rule violations"],
    [503, "Service unavailable"],
  ])(
    "GitHub HTTP %i after Zenodo publication preserves the record and retries only GitHub (%s)",
    async (status, message) => {
      world.ghFailure = {
        status,
        message,
        headers: {
          "x-github-request-id": "fixture-request",
          "x-accepted-github-permissions": "contents=write",
        },
      };
      expect((await run()).success).toBe(false);
      expect(world.row.status).toBe("zenodo-published");
      expect(world.events.at(-1)).toMatchObject({
        step: "publish_github",
        status: "error",
      });
      expect(
        world.events.find(
          (e) => e.step === "publish" && e.status === "completed",
        ).data.doi,
      ).toBe("10.5072/zenodo.123");
      expect(
        world.logs.find((e) => e.githubRequestId === "fixture-request"),
      ).toMatchObject({
        githubMessage: message,
        requiredPermissions: "contents=write",
      });
      world.ghFailure = null;
      expect((await run()).success).toBe(true);
      expect(count("POST", "/records")).toBe(1);
      expect(count("POST", "/draft/actions/publish")).toBe(1);
      expect(world.commits).toHaveLength(2);
    },
  );

  test("recognizes manual publication and never PATCHes the release again", async () => {
    publishedCheckpoint();
    world.ghPublished = true;
    expect((await run()).success).toBe(true);
    expect(count("GET", "/releases/42")).toBe(1);
    expect(world.requests.filter((r) => r.method !== "GET")).toHaveLength(0);
    expect(world.row.status).toBe("published");
  });

  test("a partial checkpoint still publishes GitHub when its release remains a draft", async () => {
    publishedCheckpoint();
    expect((await run()).success).toBe(true);
    expect(count("GET", "/releases/42")).toBe(1);
    expect(count("PATCH", "/releases/42")).toBe(1);
    expect(world.ghPublished).toBe(true);
    expect(world.row.status).toBe("published");
  });

  test.each([true, false])(
    "a changed GitHub tag cannot finish the saved checkpoint (published=%s)",
    async (published) => {
      publishedCheckpoint();
      world.ghPublished = published;
      world.ghTag = "v2.0.0";
      const result = await run();
      expect(result.success).toBe(false);
      expect(result.error).toContain("tag");
      expect(count("GET", "/releases/42")).toBe(1);
      expect(count("PATCH", "/releases/42")).toBe(0);
      expect(world.row.status).toBe("zenodo-published");
    },
  );

  test("finishes an already-published Zenodo record without a Zenodo connection", async () => {
    publishedCheckpoint();
    world.token = null;
    expect((await run()).success).toBe(true);
    expect(db.zenodoToken.findFirst).not.toHaveBeenCalled();
    expect(
      world.requests.every((request) =>
        request.url.startsWith("https://api.github.com/"),
      ),
    ).toBe(true);
    expect(world.row.status).toBe("published");
  });

  test("a repeated request for the same completed release cannot mint another Zenodo record", async () => {
    expect((await run()).success).toBe(true);
    expect((await run()).success).toBe(true);
    expect(count("POST", "/records")).toBe(1);
    expect(count("POST", "/draft/actions/publish")).toBe(1);
    expect(count("PATCH", "/releases/42")).toBe(1);
  });

  test("resolves Zenodo publication after its successful response was lost", async () => {
    world.loseZenodoResponse = true;
    expect((await run()).success).toBe(true);
    expect(count("POST", "/draft/actions/publish")).toBe(1);
    expect(world.records.size).toBe(1);
  });

  test("retry resolves GitHub publication after its successful response was lost", async () => {
    world.loseGitHubResponse = true;
    expect((await run()).success).toBe(false);
    expect((await run()).success).toBe(true);
    expect(count("PATCH", "/releases/42")).toBe(1);
    expect(count("POST", "/draft/actions/publish")).toBe(1);
  });

  test("a real Zenodo publish rejection never publishes GitHub and retains its draft for retry", async () => {
    world.zenodoPublishFailure = 403;
    expect((await run()).success).toBe(false);
    expect(count("PATCH", "/releases/42")).toBe(0);
    expect(world.row.draft_zenodo_id).toBe(123);
    world.zenodoPublishFailure = null;
    expect((await run()).success).toBe(true);
    expect(count("POST", "/records")).toBe(1);
  });

  test("failure to save the published checkpoint does not mint a second version on retry", async () => {
    world.failCheckpoint = "zenodo-published";
    expect((await run()).success).toBe(false);
    world.failCheckpoint = null;
    expect((await run()).success).toBe(true);
    expect(count("POST", "/records")).toBe(1);
    expect(count("POST", "/draft/actions/publish")).toBe(1);
  });

  test("failure to save final GitHub completion recovers without a second PATCH", async () => {
    world.failCheckpoint = "published";
    expect((await run()).success).toBe(false);
    world.failCheckpoint = null;
    expect((await run()).success).toBe(true);
    expect(count("PATCH", "/releases/42")).toBe(1);
  });

  test("failed repository commit retains the DOI draft, then safely resumes it", async () => {
    world.failCommit = true;
    expect((await run()).success).toBe(false);
    expect(world.row.draft_zenodo_id).toBe(123);
    expect(count("POST", "/draft/actions/publish")).toBe(0);
    world.failCommit = false;
    expect((await run()).success).toBe(true);
    expect(world.records.size).toBe(1);
  });

  test("invalid metadata before any repository mutation discards only the new draft", async () => {
    world.intercept = async (url, init) =>
      url.pathname.endsWith("/draft") && init.method === "PUT"
        ? json({
            errors: [
              { field: "metadata.creators", messages: ["Missing creator"] },
            ],
          })
        : null;
    expect((await run()).success).toBe(false);
    expect(world.records.size).toBe(0);
    expect(world.commits).toHaveLength(0);
    expect(world.row.draft_zenodo_id).toBeNull();
  });

  test("conflicting source and asset filenames never overwrite a file", async () => {
    world.assetName = "fixture-repository-v1.0.0.zip";
    expect((await run()).success).toBe(true);
    const uploaded = [...world.records.get(123).files.values()].map(
      (f) => f.bytes,
    );
    expect(uploaded).toEqual(
      expect.arrayContaining([world.zipBytes, world.assetBytes]),
    );
    expect(uploaded).toHaveLength(2);
  });

  test("secrets and signed SSO URLs never appear in GitHub diagnostics", async () => {
    world.ghFailure = {
      status: 403,
      message: "SAML required",
      headers: {
        "x-github-sso":
          "required; url=https://example.invalid/sensitive-auth-link",
      },
    };
    await run();
    const logs = JSON.stringify(world.logs);
    expect(logs).not.toContain(options.userAccessToken);
    expect(logs).not.toContain("fixture-zenodo-token");
    expect(logs).not.toContain("sensitive-auth-link");
    expect(world.logs.some((l) => l.ssoRequired)).toBe(true);
  });
});

describe("selection and publication locks", () => {
  test("saving the same release preserves a published checkpoint", async () => {
    publishedCheckpoint();
    await service.saveZenodoReleaseSelection({
      ...options,
      useExistingDeposition: false,
    });
    expect(world.row.status).toBe("zenodo-published");
    expect(world.row.last_published_zenodo_doi).toBe("10.5072/zenodo.123");
  });

  test("choosing another release resets its working draft without deleting the previous DOI", async () => {
    publishedCheckpoint();
    await service.saveZenodoReleaseSelection({
      ...options,
      release: "43",
      useExistingDeposition: false,
    });
    expect(world.row.status).toBe("draft");
    expect(world.row.github_release_id).toBe(43);
    expect(world.row.last_published_zenodo_doi).toBe("10.5072/zenodo.123");
  });

  test("only one simultaneous lock claim succeeds", async () => {
    const claims = await Promise.all([
      service.claimPublicationLock(10),
      service.claimPublicationLock(10),
    ]);
    expect(claims.filter(Boolean)).toHaveLength(1);
    await claims.find(Boolean)();
    expect(await service.isPublicationRunning(10)).toBe(false);
  });

  test("a stale lock can be reclaimed after a process dies", async () => {
    world.row.publish_lock_at = new Date(Date.now() - 6 * 60_000);
    expect(await service.isPublicationRunning(10)).toBe(false);
    const release = await service.claimPublicationLock(10);
    expect(release).toEqual(expect.any(Function));
    await release();
  });
});

describe("token lifecycle", () => {
  test("a personal token never invokes OAuth refresh", async () => {
    expect(await service.getZenodoAccessToken(userId)).toBe(
      "fixture-zenodo-token",
    );
    expect(world.requests).toHaveLength(0);
  });

  test("concurrent requests share one refresh and store encrypted rotated tokens", async () => {
    world.token = {
      token: "old-access",
      token_type: "oauth",
      refresh_token: "old-refresh",
      expires_at: new Date(0),
    };
    const values = await Promise.all(
      Array.from({ length: 5 }, () => service.getZenodoAccessToken(userId)),
    );
    expect(values).toEqual(Array(5).fill("rotated-access-token"));
    expect(count("POST", "/oauth/token")).toBe(1);
    expect(world.token.token).toMatch(/^enc:v1:/);
    expect(
      crypto.decryptToken(
        world.token.refresh_token,
        crypto.zenodoTokenContext(userId, "refresh_token"),
      ),
    ).toBe("rotated-refresh-token");
  });

  test("HTML traffic filtering retains the stored connection", async () => {
    world.tokenFailure = () =>
      new Response("<html>unusual traffic</html>", {
        status: 403,
        headers: { "Content-Type": "text/html" },
      });
    expect(await service.validateZenodoToken(userId)).toMatchObject({
      valid: false,
      reason: "unreachable",
    });
    expect(world.token).not.toBeNull();
  });

  test("a structured token rejection removes the connection", async () => {
    world.tokenFailure = () => json({ message: "Token revoked" }, 403);
    expect(await service.validateZenodoToken(userId)).toMatchObject({
      valid: false,
      reason: "rejected",
    });
    expect(world.token).toBeNull();
    expect(db.zenodoToken.delete).toHaveBeenCalledTimes(1);
  });

  test("an OAuth token with enough lifetime is not refreshed", async () => {
    world.token = {
      token: "unexpired",
      token_type: "oauth",
      refresh_token: "refresh-fixture",
      expires_at: new Date(Date.now() + 60 * 60_000),
    };
    expect(await service.getZenodoAccessToken("unexpired-user")).toBe(
      "unexpired",
    );
    expect(world.requests).toHaveLength(0);
  });

  test("a failed refresh keeps the current token and backs off repeated refresh attempts", async () => {
    world.token = {
      token: "still-usable",
      token_type: "oauth",
      refresh_token: "refresh-fixture",
      expires_at: new Date(0),
    };
    world.refreshResponse = () => json({ error: "invalid_grant" }, 400);
    expect(await service.getZenodoAccessToken("failed-refresh-user")).toBe(
      "still-usable",
    );
    expect(await service.getZenodoAccessToken("failed-refresh-user")).toBe(
      "still-usable",
    );
    expect(count("POST", "/oauth/token")).toBe(1);
    expect(db.zenodoToken.updateMany).not.toHaveBeenCalled();
  });

  test("a malformed refresh response is never stored as credentials", async () => {
    world.token = {
      token: "old-access",
      token_type: "oauth",
      refresh_token: "old-refresh",
      expires_at: new Date(0),
    };
    world.refreshResponse = () =>
      json({ access_token: "new-access-without-refresh" });
    expect(await service.getZenodoAccessToken("malformed-refresh-user")).toBe(
      "old-access",
    );
    expect(db.zenodoToken.updateMany).not.toHaveBeenCalled();
  });

  test("an in-flight OAuth refresh cannot overwrite a newly connected personal token", async () => {
    world.token = {
      token: "old-access",
      token_type: "oauth",
      refresh_token: "old-refresh",
      expires_at: new Date(0),
    };
    world.refreshResponse = () => {
      world.token = {
        token: "new-personal",
        token_type: "personal",
        refresh_token: null,
        expires_at: null,
      };
      return json({
        access_token: "rotated-access",
        refresh_token: "rotated-refresh",
        expires_in: 3600,
      });
    };
    await service.getZenodoAccessToken("switched-token-user");
    expect(world.token.token_type).toBe("personal");
    expect(world.token.token).toBe("new-personal");
  });

  test("an unreadable encrypted token is treated as a missing connection", async () => {
    world.token.token = crypto.encryptToken("secret", "another-account");
    expect(await service.getZenodoAccessToken(userId)).toBeNull();
    expect(world.requests).toHaveLength(0);
  });

  test("connecting a personal token stores it encrypted and removes the previous refresh token", async () => {
    expect(
      await service.connectZenodoPersonalToken(userId, "new-personal-secret"),
    ).toBe("connected");
    expect(world.token.token_type).toBe("personal");
    expect(world.token.refresh_token).toBeNull();
    expect(world.token.token).toMatch(/^enc:v1:/);
    expect(JSON.stringify(world.logs)).not.toContain("new-personal-secret");
  });

  test("a rejected new personal token never replaces the existing connection", async () => {
    world.tokenFailure = () => json({ message: "Rejected" }, 403);
    expect(
      await service.connectZenodoPersonalToken(userId, "rejected-secret"),
    ).toBe("rejected");
    expect(world.token.token).toBe("fixture-zenodo-token");
    expect(db.zenodoToken.upsert).not.toHaveBeenCalled();
  });
});
