import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { dump, load } from "js-yaml";

// Runs the pinned pnpm in throwaway projects that use Codefair's real
// pnpm-workspace.yaml. Every rule has an install that must succeed and one that
// must be refused, so a broken setup cannot pass as a working rule.
const ui = fileURLToPath(new URL("../../", import.meta.url));
const read = (path) => readFileSync(resolve(ui, path), "utf8");
const manifest = JSON.parse(read("package.json"));
const policy = load(read("pnpm-workspace.yaml"));
const root = mkdtempSync(join(tmpdir(), "codefair-pnpm-"));
after(() => rmSync(root, { force: true, recursive: true }));

const HUNDRED_YEARS = 100 * 365 * 24 * 60;

function pnpm(cwd, ...args) {
  // One command string: Windows needs a shell to start pnpm
  const result = spawnSync(["pnpm", ...args].join(" "), {
    cwd,
    encoding: "utf8",
    env: { ...process.env, CI: "true" },
    shell: true,
    timeout: 60_000,
  });
  return {
    // pnpm wraps long messages, so compare them without line breaks
    output: `${result.stdout}${result.stderr}`.replace(/\s+/g, " "),
    status: result.status,
  };
}

function writeProject(dir, dependencies, overrides = {}) {
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({
      name: "policy-fixture",
      dependencies,
      packageManager: manifest.packageManager,
      private: true,
    }),
  );
  writeFileSync(
    join(dir, "pnpm-workspace.yaml"),
    dump({ ...policy, ...overrides }),
  );
}

function project(name, dependencies, overrides) {
  const dir = join(root, name);
  mkdirSync(dir);
  writeProject(dir, dependencies, overrides);
  return dir;
}

/** Creates a local package and returns the dependency range that installs it. */
function localPackage(name, contents) {
  const dir = join(root, `${name}-source`);
  mkdirSync(dir);
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({ name, version: "1.0.0", ...contents }),
  );
  const packed = pnpm(dir, "pack");
  assert.equal(packed.status, 0, packed.output);
  return `file:../${name}-source/${name}-1.0.0.tgz`;
}

function assertInstalls(result) {
  assert.equal(result.status, 0, result.output);
}

function assertRefused(result, reason) {
  assert.notEqual(result.status, 0, "pnpm accepted an install it must refuse");
  assert.match(result.output, reason);
}

describe("repository setup", () => {
  test("package.json pins an exact pnpm version and Docker uses the same one", () => {
    assert.match(manifest.packageManager, /^pnpm@\d+\.\d+\.\d+$/);
    assert.ok(
      read("Dockerfile").includes(`--global ${manifest.packageManager} `),
      "Dockerfile installs a different pnpm version",
    );
  });

  test("pnpm-lock.yaml is the only JavaScript lockfile", () => {
    assert.ok(existsSync(resolve(ui, "pnpm-lock.yaml")));
    for (const other of ["yarn.lock", "package-lock.json", "bun.lock"])
      assert.ok(!existsSync(resolve(ui, other)), `${other} must not exist`);
  });

  test("workflows never install with another package manager", () => {
    const workflows = resolve(ui, "../.github/workflows");
    for (const file of readdirSync(workflows)) {
      const { jobs } = load(readFileSync(join(workflows, file), "utf8"));
      const commands = Object.values(jobs)
        .flatMap((job) => job.steps ?? [])
        .map((step) => step.run ?? "")
        .join("\n");
      assert.doesNotMatch(commands, /\byarn\b|\bnpm (ci|i|install|add)\b/, file);
      assert.doesNotMatch(
        commands,
        /pnpm install(?! --frozen-lockfile)/,
        `${file} must install with --frozen-lockfile`,
      );
    }
  });

  test("the safety settings are on and every build approval is decided", () => {
    assert.ok(policy.minimumReleaseAge >= 7200, "wait at least five days");
    assert.equal(policy.minimumReleaseAgeStrict, true);
    assert.equal(policy.minimumReleaseAgeIgnoreMissingTime, false);
    assert.equal(policy.trustLockfile, false);
    assert.equal(policy.blockExoticSubdeps, true);
    assert.notEqual(policy.dangerouslyAllowAllBuilds, true);
    // Listed here too, so adding or dropping an approval is a deliberate change
    assert.deepEqual(policy.allowBuilds, {
      "@parcel/watcher": true,
      "@prisma/client": true,
      "@prisma/engines": true,
      esbuild: true,
      prisma: true,
      sharp: true,
      "unrs-resolver": true,
      "vue-demi": true,
    });
  });
});

describe("lockfile", () => {
  test("PASS: a matching lockfile installs", () => {
    const dir = project("lock-current", { ms: "2.1.3" });
    assertInstalls(pnpm(dir, "install", "--lockfile-only"));
    assertInstalls(pnpm(dir, "install", "--frozen-lockfile"));
  });

  test("FAIL: package.json changed without updating the lockfile", () => {
    const dir = project("lock-stale", { ms: "2.1.3" });
    assertInstalls(pnpm(dir, "install", "--lockfile-only"));
    writeProject(dir, { ms: "2.1.2" });
    assertRefused(
      pnpm(dir, "install", "--frozen-lockfile"),
      /lockfile: 2\.1\.3, manifest: 2\.1\.2/,
    );
  });
});

describe("release age", () => {
  test("PASS: a release older than the waiting period installs", () => {
    assertInstalls(pnpm(project("age-old", { ms: "2.1.3" }), "install"));
  });

  // Raising the limit makes an old release count as too new, so these do not
  // depend on what was published this week.
  test("FAIL: a release newer than the waiting period", () => {
    const dir = project(
      "age-new",
      { ms: "2.1.3" },
      { minimumReleaseAge: HUNDRED_YEARS },
    );
    assertRefused(pnpm(dir, "install"), /minimumReleaseAge/);
  });

  test("FAIL: a too-new release already written to the lockfile", () => {
    const dir = project("age-locked", { ms: "2.1.3" });
    assertInstalls(pnpm(dir, "install", "--lockfile-only"));
    writeProject(dir, { ms: "2.1.3" }, { minimumReleaseAge: HUNDRED_YEARS });
    assertRefused(
      pnpm(dir, "install", "--frozen-lockfile"),
      /minimumReleaseAge|bypassed the policy/,
    );
  });
});

describe("dependency sources", () => {
  test("PASS: a package whose dependency comes from npm", () => {
    const range = localPackage("registry-parent", {
      dependencies: { ms: "2.1.3" },
    });
    const dir = project("source-npm", { "registry-parent": range });
    assertInstalls(pnpm(dir, "install"));
  });

  test("FAIL: a package whose dependency comes from a git repository", () => {
    const range = localPackage("git-parent", {
      dependencies: { "is-number": "github:jonschlinkert/is-number#7.0.0" },
    });
    const dir = project("source-git", { "git-parent": range });
    assertRefused(pnpm(dir, "install"), /blockExoticSubdeps/);
  });
});

describe("install scripts", () => {
  const scripts = {
    scripts: {
      postinstall: `node -e "require('fs').writeFileSync('script-ran','')"`,
    },
  };

  test("PASS: an approved package runs its install script", () => {
    const range = localPackage("approved-build", scripts);
    const dir = project(
      "build-approved",
      { "approved-build": range },
      { allowBuilds: { [`approved-build@${range}`]: true } },
    );
    assertInstalls(pnpm(dir, "install"));
    assert.ok(existsSync(join(dir, "node_modules/approved-build/script-ran")));
  });

  test("FAIL: an unapproved package is refused and its script never runs", () => {
    const range = localPackage("unapproved-build", scripts);
    const dir = project("build-unapproved", { "unapproved-build": range });
    assertRefused(pnpm(dir, "install"), /ERR_PNPM_IGNORED_BUILDS/);
    assert.ok(
      !existsSync(join(dir, "node_modules/unapproved-build/script-ran")),
    );
  });
});
