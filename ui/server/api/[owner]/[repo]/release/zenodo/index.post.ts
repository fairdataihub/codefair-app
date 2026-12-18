/**
 * POST /api/[owner]/[repo]/release/zenodo
 *
 * Saves the user's release configuration to the database.
 * When `publish: true`, immediately streams the full Zenodo publication
 * workflow back to the client via Server-Sent Events (SSE).
 *
 * Replaces the previous approach of injecting a hidden HTML comment into
 * the dashboard issue to trigger the bot.
 */
import { z } from "zod";
import type { User } from "lucia";
import {
  beginZenodoPublication,
  claimPublicationLock,
  isPublicationRunning,
  saveZenodoReleaseSelection,
  validateZenodoToken,
} from "~/server/services/archival/zenodo";
import type { PublicationProgressEvent } from "~/server/services/archival/interface";
import { assertZenodoNotOff } from "~/server/utils/maintenance";

const bodySchema = z
  .object({
    metadata: z.object({
      accessRight: z.string(),
      version: z.string(),
    }),
    /** When true, start the publication immediately via SSE. */
    publish: z.boolean(),
    release: z.string(),
    tag: z.string(),
    useExistingDeposition: z.boolean(),
    zenodoDepositionId: z.string(),
  })
  .strict();

export default defineEventHandler(async (event) => {
  protectRoute(event);

  const user = event.context.user as User | null;

  const { owner, repo } = event.context.params as {
    owner: string;
    repo: string;
  };

  // Validate body
  const rawBody = await readBody(event);
  if (!rawBody) {
    throw createError({
      statusCode: 400,
      statusMessage: "Missing request body",
    });
  }

  const parsed = bodySchema.safeParse(rawBody);
  if (!parsed.success) {
    throw createError({
      statusCode: 400,
      statusMessage: "Invalid request parameters",
    });
  }

  const {
    metadata,
    publish,
    release,
    tag,
    useExistingDeposition,
    zenodoDepositionId,
  } = parsed.data;

  // When the caller wants to link an existing deposition, the ID must be a
  // valid positive integer (empty string or "new" would produce NaN downstream)
  if (useExistingDeposition) {
    const parsedDepId = Number(zenodoDepositionId);
    if (
      !zenodoDepositionId ||
      zenodoDepositionId === "new" ||
      !/^[1-9]\d*$/.test(zenodoDepositionId) ||
      !Number.isSafeInteger(parsedDepId) ||
      parsedDepId <= 0
    ) {
      throw createError({
        statusCode: 400,
        statusMessage:
          "A valid numeric deposition ID is required when useExistingDeposition is true",
      });
    }
  }

  // Auth / permission checks
  await repoWritePermissions(event, owner, repo);

  const installation = await prisma.installation.findFirst({
    where: { owner, repo },
  });

  if (!installation) {
    throw createError({
      statusCode: 404,
      statusMessage: "installation-not-found",
    });
  }

  const existingDep = await prisma.zenodoDeposition.findFirst({
    where: { repository: { owner, repo } },
  });

  // Nothing may change while a publication for this repository is running:
  // not the release tag, not the saved form, and no second publication.
  const publishInProgress = () =>
    createError({ statusCode: 409, statusMessage: "publish-in-progress" });
  if (existingDep && (await isPublicationRunning(installation.id))) {
    throw publishInProgress();
  }

  const isPublicationReconciliation =
    (existingDep?.status === "zenodo-published" ||
      existingDep?.status === "published") &&
    existingDep.github_release_id === (parseInt(release) || null) &&
    existingDep.github_tag_name === tag;

  // Zenodo maintenance pauses new archival work. GitHub-only recovery and
  // recognition of a completed checkpoint require no Zenodo requests.
  if (publish && !isPublicationReconciliation) await assertZenodoNotOff();

  // Finishing GitHub for an already-published record needs no Zenodo access.
  if (!isPublicationReconciliation) {
    const zenodoToken = await validateZenodoToken(user?.id ?? "", {
      listRecords: false,
    });

    if (!zenodoToken.valid) {
      // An outage says nothing about the token, so don't send the user to
      // reconnect (which deletes it).
      throw createError(
        zenodoToken.reason === "unreachable"
          ? { statusCode: 503, statusMessage: "zenodo-unreachable" }
          : { statusCode: 400, statusMessage: "Zenodo token not found" },
      );
    }
  }

  // Validate GitHub release
  const ghRelease = await fetch(
    `https://api.github.com/repos/${owner}/${repo}/releases/${release}`,
    {
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${user?.access_token}`,
        "X-GitHub-Api-Version": "2022-11-28",
      },
    },
  );

  if (!ghRelease.ok) {
    throw createError({
      statusCode: 500,
      statusMessage: "GitHub release not found",
    });
  }

  const ghReleaseJson = await ghRelease.json();

  if (
    isPublicationReconciliation &&
    !ghReleaseJson.draft &&
    ghReleaseJson.tag_name !== tag
  ) {
    throw createError({
      statusCode: 400,
      statusMessage: "published-release-tag-mismatch",
    });
  }

  if (!ghReleaseJson.draft && !isPublicationReconciliation) {
    throw createError({
      statusCode: 400,
      statusMessage: "GitHub release is not a draft",
    });
  }

  // Check that no published release already claims the tag we're going to use.
  // Use `tag` from the request body (not ghReleaseJson.tag_name) because the
  // user may have selected a new tag that differs from the draft's current tag -
  // the sync step below will update the draft, but we need to validate the
  // intended tag first.
  const tagName = tag;
  const allReleasesRes = await fetch(
    `https://api.github.com/repos/${owner}/${repo}/releases?per_page=100`,
    {
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${user?.access_token}`,
        "X-GitHub-Api-Version": "2022-11-28",
      },
    },
  );
  if (allReleasesRes.ok && !isPublicationReconciliation) {
    const allReleases: any[] = await allReleasesRes.json();
    const conflict = allReleases.find(
      (r) => !r.draft && r.tag_name === tagName,
    );
    if (conflict) {
      throw createError({
        statusCode: 409,
        statusMessage: `tag-already-released`,
      });
    }
  }

  // Sync tag name if it changed
  if (ghReleaseJson.draft && ghReleaseJson.tag_name !== tag) {
    const patchRes = await fetch(
      `https://api.github.com/repos/${owner}/${repo}/releases/${release}`,
      {
        body: JSON.stringify({ tag_name: tag }),
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: `Bearer ${user?.access_token}`,
          "Content-Type": "application/json",
          "X-GitHub-Api-Version": "2022-11-28",
        },
        method: "PATCH",
      },
    );

    if (!patchRes.ok) {
      throw createError({
        statusCode: 500,
        statusMessage: "Failed to update GitHub release tag",
      });
    }
  }

  const selection = {
    metadata,
    release,
    repositoryId: installation.id,
    tag,
    useExistingDeposition,
    userId: user?.id ?? "",
  };

  // Save-only path
  if (!publish) {
    await saveZenodoReleaseSelection(selection);
    return { message: "Zenodo details saved" };
  }

  // The lock lives on the deposition row, so a first publication creates it.
  if (!existingDep) await saveZenodoReleaseSelection(selection);
  const releasePublishLock = await claimPublicationLock(installation.id);
  if (!releasePublishLock) throw publishInProgress();
  if (existingDep) {
    await saveZenodoReleaseSelection(selection).catch(async (error) => {
      await releasePublishLock();
      throw error;
    });
  }

  // SSE publication path
  setResponseHeaders(event, {
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
    "Content-Type": "text/event-stream",
  });

  const { res } = event.node;
  let clientConnected = true;

  res.on("close", () => {
    clientConnected = false;
  });

  /**
   * Writes a Server-Sent Event frame to the response stream.
   * @param data - Payload to JSON-serialize and send to the client.
   */
  const sendEvent = (data: Record<string, unknown>) => {
    if (clientConnected && !res.writableEnded) {
      res.write(`data: ${JSON.stringify(data)}\n\n`);
    }
  };

  /**
   * Forwards a publication progress event to the SSE stream.
   * @param progress - Progress event from the Zenodo publication workflow.
   */
  const onProgress = (progress: PublicationProgressEvent) => {
    sendEvent(progress as unknown as Record<string, unknown>);
  };

  // SSE comment frames keep idle proxies and browsers from dropping the stream
  // while Zenodo works without reporting progress (e.g. publishing).
  const heartbeat = setInterval(() => {
    if (clientConnected && !res.writableEnded) res.write(": keep-alive\n\n");
  }, 15_000);

  try {
    const result = await beginZenodoPublication(
      {
        depositionId:
          zenodoDepositionId && zenodoDepositionId !== "new"
            ? parseInt(zenodoDepositionId)
            : undefined,
        installationId: installation.installation_id,
        metadata,
        mode: useExistingDeposition ? "existing" : "new",
        owner,
        release,
        repo,
        repositoryId: installation.id,
        tag,
        userAccessToken: user?.access_token ?? "",
        userId: user?.id ?? "",
      },
      onProgress,
    );

    if (!result.success) {
      sendEvent({
        message: result.error ?? "Publication failed",
        status: "error",
        step: "error",
      });
    } else {
      sendEvent({
        data: result.data,
        message: "Successfully published to Zenodo!",
        status: "completed",
        step: "complete",
      });
    }
  } catch (err: any) {
    sendEvent({
      message: err?.message ?? "An unexpected error occurred",
      status: "error",
      step: "error",
    });
  } finally {
    clearInterval(heartbeat);
    await releasePublishLock();
  }

  if (!res.writableEnded) {
    res.end();
  }
});
