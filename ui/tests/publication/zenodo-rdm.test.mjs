import { describe, expect, jest, test } from "@jest/globals";
import {
  draftMetadataErrors,
  HttpError,
  uniqueZenodoFileKeys,
  ZenodoRdmClient,
  zenodoFetch,
} from "../../server/services/archival/zenodo-rdm.ts";
import { json, readBody, source } from "./http.mjs";

const base = "https://sandbox.zenodo.test/api";
const record = {
  id: "123",
  pids: { doi: { identifier: "10.5072/zenodo.123" } },
};
const client = (fetcher, token = "test-token", wait = jest.fn()) =>
  new ZenodoRdmClient(base, token, fetcher, wait);

describe("record state and versioning", () => {
  test("creates a new draft without reading or changing an existing record", async () => {
    const fetcher = jest.fn().mockResolvedValue(json(record));
    await expect(
      client(fetcher).acquireWorkingDraft("new", undefined, {
        metadata: { title: "Fixture" },
      }),
    ).resolves.toEqual({ origin: "new_deposition", record });
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher.mock.calls[0][0]).toBe(`${base}/records`);
    expect(fetcher.mock.calls[0][1].method).toBe("POST");
  });

  test("resumes a selected draft without creating another record", async () => {
    const fetcher = jest
      .fn()
      .mockResolvedValueOnce(json({}, 404))
      .mockResolvedValueOnce(json(record));
    await expect(
      client(fetcher).acquireWorkingDraft("existing", 123, {}),
    ).resolves.toEqual({ origin: "reused_draft", record });
    expect(fetcher.mock.calls.every(([, init]) => !init.method)).toBe(true);
  });

  test("versions the latest published record rather than an older selected version", async () => {
    const fetcher = jest
      .fn()
      .mockResolvedValueOnce(json(record))
      .mockResolvedValueOnce(json({ id: "125" }))
      .mockResolvedValueOnce(json({ id: "126" }));
    const result = await client(fetcher).acquireWorkingDraft(
      "existing",
      123,
      {},
    );
    expect(result.origin).toBe("new_version");
    expect(fetcher.mock.calls[2][0]).toBe(`${base}/records/125/versions`);
  });

  test.each([403, 503])(
    "never creates a version from a guessed record when resolving the latest version returns %i",
    async (status) => {
      const fetcher = jest
        .fn()
        .mockResolvedValueOnce(json(record))
        .mockResolvedValueOnce(
          json({ message: "latest version unavailable" }, status),
        )
        .mockResolvedValueOnce(json({ id: "124" }));
      await expect(
        client(fetcher).acquireWorkingDraft("existing", 123, {}),
      ).rejects.toMatchObject({ status });
      expect(
        fetcher.mock.calls.some(([, init]) => init.method === "POST"),
      ).toBe(false);
    },
  );

  test("refuses a missing selected record", async () => {
    const fetcher = jest.fn().mockResolvedValue(json({}, 404));
    await expect(
      client(fetcher).acquireWorkingDraft("existing", 123, {}),
    ).rejects.toThrow("was not found");
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  test.each([401, 403, 503])(
    "does not treat HTTP %i as a missing record",
    async (status) => {
      const fetcher = jest
        .fn()
        .mockResolvedValue(json({ message: "refused" }, status));
      await expect(client(fetcher).resolveState(123)).rejects.toMatchObject({
        status,
      });
      expect(fetcher).toHaveBeenCalledTimes(1);
    },
  );

  test("never discards a published record", async () => {
    const fetcher = jest
      .fn()
      .mockResolvedValue(json({ ...record, is_published: true }));
    await expect(client(fetcher).discardDraft(123)).rejects.toThrow(
      "already published",
    );
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});

describe("DOI and metadata integrity", () => {
  test("keeps an already reserved DOI without another request", async () => {
    const fetcher = jest.fn();
    expect(await client(fetcher).reserveDoi(123, record)).toBe(
      "10.5072/zenodo.123",
    );
    expect(fetcher).not.toHaveBeenCalled();
  });

  test("recovers a DOI reservation whose response was malformed", async () => {
    const fetcher = jest
      .fn()
      .mockResolvedValueOnce(new Response("broken", { status: 502 }))
      .mockResolvedValueOnce(json(record));
    await expect(client(fetcher).reserveDoi(123)).resolves.toBe(
      "10.5072/zenodo.123",
    );
  });

  test("refuses metadata errors saved by RDM even when the HTTP request succeeds", async () => {
    const fetcher = jest.fn().mockResolvedValue(
      json({
        errors: [
          { field: "metadata.creators", messages: ["Missing family name"] },
        ],
      }),
    );
    await expect(client(fetcher).updateMetadata(123, {})).rejects.toThrow(
      "Missing family name",
    );
    expect(
      draftMetadataErrors({
        errors: [{ field: "files", messages: ["No files yet"] }],
      }),
    ).toEqual([]);
  });

  test("keeps filenames unique after path sanitization, truncation and suffix collisions", () => {
    const names = [
      "folder/name.zip",
      "folder\\name.zip",
      "folder-name-2.zip",
      ...Array(4).fill("a".repeat(300) + ".zip"),
    ];
    const keys = uniqueZenodoFileKeys(names);
    expect(new Set(keys).size).toBe(names.length);
    expect(keys.every((key) => key.length <= 255 && !/[\\/]/.test(key))).toBe(
      true,
    );
  });

  test("normalizes current RDM publication identifiers", async () => {
    const fetcher = jest.fn().mockResolvedValue(
      json({
        ...record,
        parent: {
          id: "120",
          pids: { doi: { identifier: "10.5072/zenodo.120" } },
        },
        links: { self_html: "https://sandbox.zenodo.test/records/123" },
      }),
    );
    await expect(client(fetcher).publish(123)).resolves.toMatchObject({
      recordId: 123,
      conceptRecordId: 120,
      doi: "10.5072/zenodo.123",
      conceptDoi: "10.5072/zenodo.120",
    });
  });

  test.each(["", "0", 0, -1, 1.5, "not-an-id"])(
    "rejects an unusable published record ID (%p)",
    async (id) => {
      const fetcher = jest.fn().mockResolvedValue(json({ id }));
      await expect(client(fetcher).publish(123)).rejects.toThrow(
        "no usable ID",
      );
    },
  );
});

describe("streaming uploads", () => {
  function uploadServer(failStatus, failurePhase = "content") {
    const attempts = [];
    const fetcher = jest.fn(async (url, init) => {
      if (init.method === "DELETE") return json({});
      if (url.endsWith("/draft/files"))
        return json({
          entries: [
            {
              key: "fixture.bin",
              links: { content: `${base}/content`, commit: `${base}/commit` },
            },
          ],
        });
      if (url.endsWith("/content")) {
        attempts.push(await readBody(init.body));
        if (failStatus && failurePhase === "content")
          return json({ message: "upload refused" }, failStatus);
        return json({});
      }
      if (url.endsWith("/commit"))
        return failStatus && failurePhase === "commit"
          ? json({ message: "commit refused" }, failStatus)
          : json({});
      throw new Error(`Unexpected request: ${url}`);
    });
    return { attempts, fetcher };
  }

  test("streams exact bytes, reports progress and commits the file", async () => {
    const { attempts, fetcher } = uploadServer();
    const bytes = Uint8Array.from({ length: 64 * 1024 }, (_, i) => i % 251);
    const onBytes = jest.fn();
    await client(fetcher).uploadFile(123, "fixture.bin", source(bytes), {
      onBytes,
    });
    expect(attempts).toEqual([Buffer.from(bytes)]);
    expect(onBytes).toHaveBeenLastCalledWith(bytes.length);
    expect(fetcher.mock.calls.at(-1)[0]).toBe(`${base}/commit`);
  });

  test.each([408, 429, 500, 502, 503, 504])(
    "retries transient upload HTTP %i with a fresh stream and bounded attempts",
    async (status) => {
      const { attempts, fetcher } = uploadServer(status);
      const fixture = source();
      const open = jest.fn(fixture.open);
      const wait = jest.fn();
      await expect(
        client(fetcher, "token", wait).uploadFile(123, "fixture.bin", {
          ...fixture,
          open,
        }),
      ).rejects.toMatchObject({ status });
      expect(open).toHaveBeenCalledTimes(3);
      expect(attempts).toHaveLength(3);
      expect(
        fetcher.mock.calls.filter(([, init]) => init.method === "DELETE"),
      ).toHaveLength(2);
      expect(wait.mock.calls).toEqual([[1000], [2000]]);
    },
  );

  test.each([400, 401, 403, 404, 413, 422])(
    "does not retry permanent upload HTTP %i",
    async (status) => {
      const { attempts, fetcher } = uploadServer(status);
      await expect(
        client(fetcher).uploadFile(123, "fixture.bin", source()),
      ).rejects.toMatchObject({ status });
      expect(attempts).toHaveLength(1);
    },
  );

  test("retries a failed commit, rather than reporting an uncommitted file as uploaded", async () => {
    const { fetcher } = uploadServer(503, "commit");
    await expect(
      client(fetcher).uploadFile(123, "fixture.bin", source()),
    ).rejects.toMatchObject({ status: 503 });
    expect(
      fetcher.mock.calls.filter(([url]) => url.endsWith("/commit")),
    ).toHaveLength(3);
  });

  test("does not retry a cancelled transfer", async () => {
    const controller = new AbortController();
    controller.abort();
    const fetcher = jest.fn();
    await expect(
      client(fetcher).uploadFile(123, "fixture.bin", source(), {
        signal: controller.signal,
      }),
    ).rejects.toThrow();
    expect(fetcher).not.toHaveBeenCalled();
  });

  test("obtains the current token for every request in a long upload", async () => {
    const { fetcher } = uploadServer();
    let n = 0;
    await client(fetcher, async () => `token-${++n}`).uploadFile(
      123,
      "fixture.bin",
      source(),
    );
    expect(
      fetcher.mock.calls.map(([, init]) => init.headers.Authorization),
    ).toEqual(["Bearer token-1", "Bearer token-2", "Bearer token-3"]);
  });
});

describe("token rejection versus service failures", () => {
  test.each([401, 403])(
    "structured HTTP %i is identifiable as a rejected token",
    async (status) => {
      await expect(
        client(async () =>
          json({ message: "denied" }, status),
        ).listUserRecords(),
      ).rejects.toMatchObject({ status, tokenRejected: true });
    },
  );

  test("HTML traffic filtering does not identify the token as invalid", async () => {
    const fetcher = async () =>
      new Response("<html>unusual traffic</html>", {
        status: 403,
        headers: { "Content-Type": "text/html" },
      });
    await expect(client(fetcher).listUserRecords()).rejects.toMatchObject({
      status: 403,
      tokenRejected: false,
    });
  });

  test("a dead-token page-size error is retried with one record to expose the auth failure", async () => {
    const fetcher = jest
      .fn()
      .mockResolvedValueOnce(json({ message: "page too large" }, 400))
      .mockResolvedValueOnce(json({ message: "denied" }, 403));
    await expect(client(fetcher).listUserRecords()).rejects.toMatchObject({
      status: 403,
      tokenRejected: true,
    });
    expect(fetcher.mock.calls[1][0]).toContain("size=1");
  });

  test("names Codefair in the User-Agent on requests to Zenodo", async () => {
    globalThis.fetch.mockResolvedValue(json({}));
    await zenodoFetch(base, { headers: { Authorization: "Bearer fixture" } });
    const headers = globalThis.fetch.mock.calls[0][1].headers;
    expect(headers.get("user-agent")).toContain("Codefair");
    expect(headers.get("authorization")).toBe("Bearer fixture");
  });

  test("deduplicates records shifted between discovery pages", async () => {
    const fetcher = jest
      .fn()
      .mockResolvedValueOnce(
        json({ hits: { total: 3, hits: [{ id: 1 }, { id: 2 }] } }),
      )
      .mockResolvedValueOnce(json({ hits: { hits: [{ id: 2 }, { id: 3 }] } }));
    expect((await client(fetcher).listUserRecords(2)).map((r) => r.id)).toEqual(
      [1, 2, 3],
    );
  });
});
