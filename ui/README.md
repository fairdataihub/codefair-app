# Codefair UI

Nuxt application and server for Codefair. Run these commands from `ui`.

## Setup

Install Node.js 24 or newer and the pinned package manager:

```sh
npm install --global pnpm@12.23.0
pnpm install --frozen-lockfile
```

No mise configuration is required. `package.json` pins pnpm, and CI and Docker
use that version too. Keep `pnpm-lock.yaml` as the only JavaScript lockfile.

`pnpm-workspace.yaml` requires every dependency version, including transitive
packages, to be at least five days old (7200 minutes). Installs fail when no
eligible version satisfies a requested range or the registry omits publish times.
Frozen installs also validate this policy. Wait for a release to age or select an
older compatible version; do not add blanket exceptions to make an install pass.

The hoisted layout preserves compatibility with the existing Nuxt modules and
Prisma runtime image. Dependency build scripts use an explicit allowlist.

## Development

```sh
pnpm dev
```

The dev server uses the port in `CODEFAIR_APP_DOMAIN` when present and otherwise
selects an available port. Configure local environment settings before starting.

## Database

For a local PostgreSQL instance, use the repository's development Compose file:

```sh
docker compose -f ./dev-docker-compose.yaml up -d
```

Confirm `DATABASE_URL` targets the intended database before running a Prisma
migration or another command that writes data. Staging and production migrations
run in their deployment workflows.

## Verification

```sh
pnpm test:publication --coverage
pnpm exec playwright install chromium
pnpm test:publication:browser
pnpm test:package-manager
pnpm typecheck
pnpm lint
pnpm build
```

See [publication test details](tests/publication/README.md) for isolated browser
checks and the separately configured live sandbox suite.

## Production

```sh
pnpm build
pnpm preview
```
