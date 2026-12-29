import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { build } from "vite";
import { compileScript, parse } from "@vue/compiler-sfc";
import ts from "typescript";
import AutoImport from "unplugin-auto-import/vite";

const ui = fileURLToPath(new URL("../../", import.meta.url));
const site = resolve(ui, "tests/browser/site");
const output = resolve(ui, "node_modules/.cache/publication-browser");
const page = resolve(
  ui,
  "pages/dashboard/[owner]/[repo]/release/zenodo.vue",
).replaceAll("\\", "/");

// Compile the actual page. Only Nuxt's surrounding app services are fixtures;
// the release controls, HTTP client, stream parser and modal stay unchanged.
await build({
  build: { chunkSizeWarningLimit: 1500, emptyOutDir: false, outDir: output },
  configFile: false,
  define: { "process.env.NODE_ENV": JSON.stringify("test") },
  envFile: false,
  logLevel: "warn",
  plugins: [
    {
      name: "publication-nuxt-fixtures",
      enforce: "pre",
      transform(source, id) {
        if (!id.endsWith(".vue")) return;
        if (id.replaceAll("\\", "/") === page)
          source = source.replace(
            '<script setup lang="ts">',
            `<script setup lang="ts">\nimport {
            $fetch, createError, definePageMeta, navigateTo, push,
            reloadNuxtApp, useFetch, useLogwatch, useMaintenance,
            useRequestHeaders, useRoute, useRouter, useUser,
          } from "#browser-composables";`,
          );
        const { descriptor } = parse(source, { filename: id });
        if (descriptor.styles.length)
          throw new Error(
            "Add fixture handling for component styles before testing this page",
          );
        // Compile SFCs without Nuxt's generated tsconfig or prepare hooks.
        // This uses the same installed Vue compiler as the application.
        const script = compileScript(descriptor, { id, inlineTemplate: true });
        return ts.transpileModule(script.content, {
          compilerOptions: {
            module: ts.ModuleKind.ESNext,
            target: ts.ScriptTarget.ESNext,
          },
        }).outputText;
      },
    },
    AutoImport({ dts: false, imports: ["vue"] }),
  ],
  resolve: {
    alias: [
      {
        find: "@/stores/breadcrumbs",
        replacement: resolve(site, "breadcrumbs.mjs"),
      },
      {
        find: "#browser-composables",
        replacement: resolve(site, "composables.mjs"),
      },
      { find: "@", replacement: ui },
    ],
  },
  root: site,
});

const child = spawn(
  process.execPath,
  [
    "--experimental-vm-modules",
    "node_modules/jest/bin/jest.js",
    "--config",
    "jest.publication-browser.config.cjs",
    "--runInBand",
    ...process.argv.slice(2),
  ],
  {
    cwd: ui,
    env: { ...process.env, CODEFAIR_BROWSER_BUILD_DIR: output },
    stdio: "inherit",
  },
);
child.once("error", (error) => {
  console.error(error.message);
  process.exitCode = 1;
});
child.once("exit", (code) => {
  process.exitCode = code ?? 1;
});
