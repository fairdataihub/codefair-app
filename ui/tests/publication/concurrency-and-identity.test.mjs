import { describe, expect, jest, test } from "@jest/globals";
import { runConcurrently } from "../../server/services/archival/run-concurrently.ts";
import {
  decryptToken,
  encryptToken,
  githubTokenContext,
  zenodoTokenContext,
} from "../../server/utils/tokenCrypto.ts";
import {
  checkZenodoOAuthState,
  signZenodoOAuthState,
} from "../../server/utils/zenodoOAuthState.ts";

describe("upload concurrency and cancellation", () => {
  test("never exceeds the configured number of simultaneous transfers", async () => {
    let active = 0;
    let maximum = 0;
    const completed = [];
    await runConcurrently(12, 3, async (index) => {
      active++;
      maximum = Math.max(maximum, active);
      await new Promise((resolve) => setImmediate(resolve));
      active--;
      completed.push(index);
    });
    expect(maximum).toBe(3);
    expect(new Set(completed).size).toBe(12);
  });

  test("the first failure aborts in-flight work and prevents more transfers starting", async () => {
    const started = [];
    let siblingAborted = false;
    await expect(
      runConcurrently(20, 2, async (index, signal) => {
        started.push(index);
        if (index === 0) {
          await new Promise((resolve) => setImmediate(resolve));
          throw new Error("Original upload failed");
        }
        await new Promise((resolve) =>
          signal.addEventListener(
            "abort",
            () => {
              siblingAborted = true;
              resolve();
            },
            { once: true },
          ),
        );
      }),
    ).rejects.toThrow("Original upload failed");
    expect(started).toEqual([0, 1]);
    expect(siblingAborted).toBe(true);
  });
});

describe("credential isolation", () => {
  const key = Buffer.alloc(32, 5);

  test("encrypted credentials cannot be read from another account or column", () => {
    const context = zenodoTokenContext("maintainer-a", "token");
    const encrypted = encryptToken("fixture-secret", context, key);
    expect(encrypted).not.toContain("fixture-secret");
    expect(decryptToken(encrypted, context, key)).toBe("fixture-secret");
    expect(
      decryptToken(encrypted, zenodoTokenContext("maintainer-b", "token"), key),
    ).toBeNull();
    expect(
      decryptToken(
        encrypted,
        zenodoTokenContext("maintainer-a", "refresh_token"),
        key,
      ),
    ).toBeNull();
    expect(decryptToken(encrypted, githubTokenContext(42), key)).toBeNull();
  });

  test("tampered ciphertext cannot be decrypted", () => {
    const context = githubTokenContext(42);
    const encrypted = encryptToken("fixture-secret", context, key);
    const parts = encrypted.split(":");
    const bytes = Buffer.from(parts.at(-1), "base64url");
    bytes[0] ^= 1;
    parts[parts.length - 1] = bytes.toString("base64url");
    expect(decryptToken(parts.join(":"), context, key)).toBeNull();
  });
});

describe("Zenodo OAuth callback identity", () => {
  const details = {
    owner: "fixture-owner",
    repo: "fixture",
    githubDetails: { githubRelease: "42", githubTag: "v1.0.0" },
  };
  function signed() {
    process.env.TOKEN_ENCRYPTION_KEY = Buffer.alloc(32, 4).toString("base64");
    return JSON.parse(signZenodoOAuthState("maintainer-a", details));
  }

  test("accepts the signed callback only for the account that initiated it", () => {
    const state = signed();
    expect(checkZenodoOAuthState(state, "maintainer-a")).toBe("valid");
    expect(checkZenodoOAuthState(state, "maintainer-b")).toBe("invalid");
  });

  test.each(["owner", "repo"])(
    "rejects a callback whose %s was changed",
    (field) => {
      const state = signed();
      state[field] = "another-target";
      expect(checkZenodoOAuthState(state, "maintainer-a")).toBe("invalid");
    },
  );

  test("rejects a callback with a different release or tag", () => {
    const state = signed();
    state.githubDetails.githubRelease = "43";
    expect(checkZenodoOAuthState(state, "maintainer-a")).toBe("invalid");
  });

  test("rejects expired state without depending on wall-clock delays", () => {
    jest.useFakeTimers();
    const state = signed();
    jest.advanceTimersByTime(31 * 60_000);
    expect(checkZenodoOAuthState(state, "maintainer-a")).toBe("expired");
  });
});
