import { createApp, defineComponent, h, Suspense } from "vue";
import * as naive from "naive-ui";
import ReleasePage from "../../../pages/dashboard/[owner]/[repo]/release/zenodo.vue";
import CardDashboard from "../../../components/card/CardDashboard.vue";
import ZenodoUploadProgress from "../../../components/zenodo/ZenodoUploadProgress.vue";

const app = createApp({
  render: () => h(Suspense, null, { default: () => h(ReleasePage) }),
});
for (const [name, component] of Object.entries(naive)) {
  if (/^N[A-Z]/.test(name)) app.component(name, component);
}
app.component("CardDashboard", CardDashboard);
app.component("ZenodoUploadProgress", ZenodoUploadProgress);
app.component("MaintenanceNotice", { render: () => null });
app.component(
  "Icon",
  defineComponent({
    name: "FixtureIcon",
    props: { name: { required: true, type: String } },
    setup: (props) => () =>
      h("span", { "aria-hidden": "true", "data-icon": props.name }),
  }),
);
app.component(
  "NuxtLink",
  defineComponent({
    name: "FixtureLink",
    props: { to: { required: true, type: String } },
    setup:
      (props, { attrs, slots }) =>
      () =>
        h("a", { ...attrs, href: props.to }, slots.default?.()),
  }),
);
app.mount("#app");
