import { readFileSync } from "node:fs";
import { expect, jest, test } from "@jest/globals";
import { compile } from "@vue/compiler-dom";
import { parse } from "@vue/compiler-sfc";
import { renderToString } from "@vue/server-renderer";
import ts from "typescript";
import * as Vue from "vue";

const source = readFileSync(
  new URL(
    "../../pages/dashboard/[owner]/[repo]/release/zenodo.vue",
    import.meta.url,
  ),
  "utf8",
);
const { descriptor } = parse(source);
const script = ts.createSourceFile(
  "page.ts",
  descriptor.scriptSetup.content,
  ts.ScriptTarget.Latest,
  true,
);
const names = ["hasPendingGitHubRelease", "finishSavedGitHubRelease"];
const declarations = script.statements
  .filter(
    (statement) =>
      ts.isVariableStatement(statement) &&
      statement.declarationList.declarations.some((declaration) =>
        names.includes(declaration.name.getText(script)),
      ),
  )
  .map((statement) => statement.getText(script))
  .join("\n");
const javascript = (text) =>
  ts.transpileModule(text, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;

function findRecovery(node, ancestors = []) {
  if (
    node.type === 1 &&
    node.props.some(
      (prop) =>
        prop.type === 6 &&
        prop.name === "data-testid" &&
        prop.value?.content === "github-release-recovery",
    )
  )
    return { node, ancestors };
  for (const child of node.children ?? []) {
    const found = findRecovery(child, [...ancestors, node]);
    if (found) return found;
  }
}
const recovery = findRecovery(descriptor.template.ast);

function model(overrides = {}) {
  const data = Vue.ref({
    zenodoWorkflowStatus: "zenodo-published",
    lastSelectedGithubRelease: 42,
    lastSelectedGithubTag: "v1.0.0",
    lastPublishedZenodoDoi: "10.5072/zenodo.123",
    zenodoMetadata: { accessRight: "open", version: "1.0.0" },
    ...overrides,
  });
  const githubFormValue = Vue.ref({ release: "43", tag: "v2.0.0" });
  const zenodoFormValue = Vue.ref({ accessRight: null, version: "" });
  const selectedExistingDeposition = Vue.ref("existing");
  const start = jest.fn(async () => {});
  // Evaluate the page's actual recovery declarations; Nuxt and remote services
  // are unnecessary for rendering and exercising this isolated control.
  const state = new Function(
    "computed",
    "data",
    "githubFormValue",
    "zenodoFormValue",
    "selectedExistingDeposition",
    "startZenodoPublishProcess",
    javascript(declarations) +
      "\nreturn { hasPendingGitHubRelease, finishSavedGitHubRelease };",
  )(
    Vue.computed,
    data,
    githubFormValue,
    zenodoFormValue,
    selectedExistingDeposition,
    start,
  );
  return {
    ...state,
    data,
    githubFormValue,
    zenodoFormValue,
    selectedExistingDeposition,
    start,
  };
}

async function renderRecovery(state) {
  expect(recovery).toBeDefined();
  const actions = [];
  const render = new Function(
    "Vue",
    javascript(
      compile(recovery.node.loc.source, {
        mode: "function",
        prefixIdentifiers: true,
        expressionPlugins: ["typescript"],
      }).code,
    ),
  )(Vue);
  const app = Vue.createSSRApp({
    setup: () => ({
      ...state,
      haveValidZenodoToken: false,
      zenodoPaused: true,
      zenodoPublishSpinner: false,
      zenodoPreflightError: null,
      zenodoDoiUrl: (doi) => `https://doi.org/${doi}`,
    }),
    render,
  });
  const wrapper = (tag) =>
    Vue.defineComponent({
      setup:
        (_props, { attrs, slots }) =>
        () =>
          Vue.h(tag, attrs, slots.content?.() ?? slots.default?.()),
    });
  app.component("CardDashboard", wrapper("section"));
  app.component("NFlex", wrapper("div"));
  app.component("NAlert", wrapper("p"));
  app.component(
    "NuxtLink",
    Vue.defineComponent({
      props: ["to"],
      setup:
        (props, { slots }) =>
        () =>
          Vue.h("a", { href: props.to }, slots.default?.()),
    }),
  );
  app.component(
    "NButton",
    Vue.defineComponent({
      props: ["loading"],
      setup: (_props, { attrs, slots }) => {
        actions.push(attrs.onClick);
        return () => Vue.h("button", attrs, slots.default?.());
      },
    }),
  );
  return { html: await renderToString(app), actions };
}

test("saved GitHub recovery renders and submits during Zenodo disconnection and maintenance", async () => {
  const conditions = recovery.ancestors
    .flatMap((node) => node.props ?? [])
    .filter((prop) => prop.type === 7 && prop.name === "if")
    .map((prop) => prop.exp?.content);
  expect(conditions).not.toEqual(
    expect.arrayContaining([
      expect.stringMatching(/haveValidZenodoToken|zenodoPaused|allConfirmed/),
    ]),
  );
  const state = model();
  const { html, actions } = await renderRecovery(state);
  expect(html).toContain("Finish GitHub release");
  expect(html).toContain("https://doi.org/10.5072/zenodo.123");
  expect(html).not.toContain("disabled");
  expect(actions).toHaveLength(1);
  await actions[0]();
  expect(state.start).toHaveBeenCalledWith(true);
  expect(state.githubFormValue.value).toMatchObject({
    release: "42",
    tag: "v1.0.0",
  });
  expect(state.zenodoFormValue.value).toEqual({
    accessRight: "open",
    version: "1.0.0",
  });
  expect(state.selectedExistingDeposition.value).toBe("new");
});

test.each([
  { zenodoWorkflowStatus: "draft" },
  { zenodoWorkflowStatus: "published" },
  { lastSelectedGithubRelease: null },
  { lastPublishedZenodoDoi: null },
])(
  "a missing pending checkpoint exposes no recovery action (%j)",
  async (overrides) => {
    const state = model(overrides);
    const { html, actions } = await renderRecovery(state);
    expect(html).not.toContain("Finish GitHub release");
    expect(actions).toHaveLength(0);
    await state.finishSavedGitHubRelease();
    expect(state.start).not.toHaveBeenCalled();
  },
);
