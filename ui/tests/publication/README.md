# Publication regression tests

Run `pnpm test:publication` from `ui`. Add `--coverage` to produce a coverage
report. These tests run the actual orchestrator, RDM client, upload scheduler,
token encryption, OAuth state validation and publication request handler. They
replace database access, repository commits and HTTP with isolated fixtures.
Unexpected network requests fail. No `.env`, credentials or database are needed.

The suite covers file integrity, bounded retries, cancellations, DOI reuse,
publication checkpoints, manual GitHub publication, lost responses, failed
repository/database writes, token rotation, HTTP auth failures, concurrent lock
claims, malformed selections, SSE errors and browser disconnects. It tests
recovery guarantees; it cannot predict all upstream service failures.

## Deployment checks

`Zenodo publication tests` runs on PRs targeting staging or main. Both deployment
workflows call the same suite. Database migration and validator deployment wait
for it, and UI deployment waits for migration. A failing suite prevents those
deployment steps even when the branch was pushed directly.

To also prevent merging a failing PR, make `Zenodo publication regression` a
required status check in the repository's branch protection/rulesets. Adding a
workflow does not change those repository settings.

## Real GitHub and Zenodo sandbox tests

Live tests are separate because they create real test releases, metadata commits
and Zenodo sandbox records. They do not use Codefair's database. Run them only
against a private disposable repository named `codefair-release-repro-*` or
`codefair-publication-tests-*`, with Actions disabled. The runner checks both
conditions before it seeds files. Keep the repository for inspecting a failure.

1. Copy `tests/publication/credentials.env.example` to
   `ui/.env.publication-test.local` (ignored by Git).
2. Fill `CODEFAIR_TEST_GITHUB_TOKEN` with a disposable token that can read and
   write that repository, and `CODEFAIR_TEST_SANDBOX_ZENODO_TOKEN` with a **Zenodo sandbox**
   bearer token that can create and publish deposits. For a fine-grained GitHub
   token, select only the disposable repository, grant Contents read/write and
   Administration read-only (for the Actions-disabled check), and use a short
   expiration. Do not paste tokens into issues, PRs or test reports. An OAuth
   access token works; a sandbox personal
   token needs `deposit:write` and `deposit:actions`.
3. Set `CODEFAIR_TEST_GITHUB_REPOSITORY` to the fixture and keep the explicit
   `CODEFAIR_RUN_LIVE_PUBLICATION_TESTS=1` opt-in.
4. Run `pnpm test:publication:live:local` from `ui` to load that local file.
   CI uses `pnpm test:publication:live` with credentials supplied through its
   environment; it does not read or require a local dotenv file.

The test seeds citation metadata, generates a 256 KiB binary asset, runs the real
publication workflow, injects one GitHub 403 after real Zenodo publication, then
retries and verifies that it kept the DOI and did not create another record.
It downloads the archived files and compares SHA-256 hashes. It then publishes
version 2.0.0 through the existing-record path, checks for a distinct version DOI
and the same concept DOI, and verifies that version 1.0.0's metadata and bytes
remain unchanged. Repeating the completed second request must create no further
version. A successful run publishes **two GitHub test releases and two Zenodo
sandbox versions in one record family**.

The result artifact
in `ui/test-results/publication-sandbox.json` contains identifiers and checksums,
not credentials. No production Zenodo endpoint is accepted. Downloads may follow
GitHub's official CDN and Zenodo's sandbox CERN download redirects; authorization
is removed across origins. Upload hashes are computed inline with the outgoing
stream so verification follows network backpressure.

The sandbox run uses the supplied GitHub credential for both metadata commits
and publication. The separate live App/OAuth matrix established the credential
switch behavior; this runner does not provision an App or test organization SSO.
OAuth refresh and revocation are simulated in the credential-free regression
suite. The live test does not automatically revoke tokens or refresh a shared
Zenodo connection. Its small fixture does not establish large-file throughput,
high file-count limits, deployed proxy behavior, real database/process recovery
or organization-specific authorization. Those require separate fixture profiles
and staging checks.

For GitHub Actions, create a `publication-sandbox` environment with secrets
`CODEFAIR_TEST_GITHUB_TOKEN`, `CODEFAIR_TEST_SANDBOX_ZENODO_TOKEN` and variable
`CODEFAIR_TEST_GITHUB_REPOSITORY`. Configure an environment reviewer if required.
Run `Zenodo sandbox integration` manually after the workflow has reached the
default branch. Never expose these secrets to PR test jobs.

## Browser recovery checks

Run these from `ui`:

```sh
pnpm playwright install chromium # First run on this machine
pnpm test:publication:browser
```

The runner compiles the actual release page and its recovery/progress components
with the installed Vue compiler. Headless Chromium talks to the actual publication
POST handler, service and RDM client through an isolated HTTP fixture. The server
binds only to loopback on an OS-assigned port and closes when the suite finishes.
It does not start Nuxt, load `.env`, or need a database or service credentials.

The tests establish a partial checkpoint using the real service and simulated
GitHub/Zenodo responses, then exercise browser controls to verify:

- A GitHub failure leaves the published Zenodo link visible and its progress step
  complete; retry finishes GitHub with the same DOI and exactly one Zenodo record.
- Reloading keeps recovery available while Zenodo is disconnected and paused.
- An already manually published GitHub release completes without another PATCH.
- A changed release tag produces an error and keeps the checkpoint intact.

Screenshots and Playwright traces go to `test-results/publication-browser/`.
For example, `pnpm playwright show-trace <trace.zip>` opens a saved trace.
CI requests 14 days of artifact retention. Set the repository Actions artifact
and log retention to at least 14 days too; a lower repository setting shortens
the actual retention period. Both regression and browser jobs must
pass before either deployment workflow can continue.

The browser fixture substitutes authentication, persistence, Nuxt app services and
external APIs. It tests the real page-to-handler recovery path, including SSE,
but does not verify staging cookies, deployed database behavior, proxy settings
or real organization OAuth permissions. The separate sandbox suite checks real
GitHub/Zenodo requests; deployed-environment checks remain separate.

## Dispose of credentials

After testing, revoke the dedicated Zenodo token in the sandbox account's
Applications settings. Delete a dedicated GitHub personal access token from
GitHub Settings > Developer settings > Personal access tokens. For a GitHub OAuth
token, the OAuth application's owner
can revoke the specific access token using `DELETE /applications/{client_id}/token`.
Revoking the application's entire authorization affects its other tokens too.
Do not revoke an everyday Codefair connection as part of test cleanup. Remove
the local test credentials and Actions secrets when they are no longer needed.
