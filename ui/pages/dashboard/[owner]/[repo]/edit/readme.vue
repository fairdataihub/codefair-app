<script setup lang="ts">
import { MdEditor, config } from "md-editor-v3";
import TargetBlankExtension from "@/utils/TargetBlankExtension";
import { useBreadcrumbsStore } from "@/stores/breadcrumbs";

const colorMode = useColorMode();
const isDark = computed({
  get: () => colorMode.value === "dark",
  set: (v) => (colorMode.preference = v ? "dark" : "light"),
});

config({
  editorConfig: {
    languageUserDefined: {
      "en-US": {
        footer: {
          markdownTotal: "Character Count",
          scrollAuto: "Scroll Auto",
        },
      },
      // toolBarsExclude: ["preview", "fullscreen"],
    },
  },

  markdownItConfig(md) {
    // GitHub joins single line breaks in Markdown files
    md.set({ breaks: false });
    md.use(TargetBlankExtension);
  },
});

definePageMeta({
  middleware: ["protected"],
});

const breadcrumbsStore = useBreadcrumbsStore();
breadcrumbsStore.showBreadcrumbs();
breadcrumbsStore.setFeature({
  id: "edit-readme",
  name: "Edit README",
  icon: "gg:readme",
});

const route = useRoute();

const { owner, repo } = route.params as { owner: string; repo: string };

const logwatch = useLogwatch();

const readmeContent = ref("");

const displayReadmeEditor = ref(false);
const submitLoading = ref(false);

const showSuccessModal = ref(false);
const pullRequestURL = ref("");

const { data, error } = await useFetch(`/api/${owner}/${repo}/readme`, {
  headers: useRequestHeaders(["cookie"]),
  method: "GET",
});

if (error.value) {
  push.error({
    title: "Failed to fetch readme details",
    message: "Please try again later",
  });

  console.error("Failed to fetch readme details:", error.value);
  logwatch.error("readme.fetch", "Failed to fetch readme details", {
    error: error.value,
    owner,
    repo,
  });

  throw createError(error.value);
}

if (data.value) {
  readmeContent.value = data.value?.readmeContent ?? "";
  displayReadmeEditor.value = true;
}

const sanitize = createMarkdownSanitizer({
  appHostname: useRequestURL().hostname,
  owner,
  path: data.value?.readmePath,
  repo,
});

const saveReadmeDraft = async () => {
  submitLoading.value = true;

  const body = {
    readmeContent: readmeContent.value,
  };

  await $fetch(`/api/${owner}/${repo}/readme`, {
    body: JSON.stringify(body),
    headers: useRequestHeaders(["cookie"]),
    method: "PUT",
  })
    .then((_response) => {
      push.success({
        title: "Draft saved",
        message: "You can continue editing now or come back later",
      });
    })
    .catch((error) => {
      console.error("Failed to save README draft:", error);
      logwatch.error("readme.saveDraft", "Failed to save README draft", {
        error,
        owner,
        repo,
      });
      push.error({
        title: "Failed to save README draft",
        message: "Please try again later",
      });
    })
    .finally(() => {
      submitLoading.value = false;
    });
};

const saveReadmeAndPush = async () => {
  submitLoading.value = true;

  const body = {
    readmeContent: readmeContent.value,
  };

  await $fetch(`/api/${owner}/${repo}/readme`, {
    body: JSON.stringify(body),
    headers: useRequestHeaders(["cookie"]),
    method: "POST",
  })
    .then((response) => {
      if ("prUrl" in response) {
        push.success({
          title: "README pushed to repository",
          message: "Review the changes in the repository",
        });

        showSuccessModal.value = true;
        pullRequestURL.value = response.prUrl;
      } else {
        push.error({
          title: "Failed to push README to repository",
          message: "Please try again later",
        });
      }
    })
    .catch((error) => {
      console.error("Failed to push README to repository:", error);
      logwatch.error("readme.push", "Failed to push README to repository", {
        error,
        owner,
        repo,
      });
      push.error({
        title: "Failed to push README to repository",
        message: "Please try again later",
      });
    })
    .finally(() => {
      submitLoading.value = false;
    });
};

const navigateToPR = () => {
  showSuccessModal.value = false;
  window.open(pullRequestURL.value, "_blank");
};
</script>

<template>
  <main class="pb-8">
    <section
      class="mx-auto max-w-screen-xl rounded-md border-[1px] border-gray-200 bg-white p-8 shadow-md dark:bg-gray-600"
    >
      <n-flex vertical size="large" class="pb-5">
        <div class="flex flex-row justify-between">
          <h1 class="text-2xl font-bold dark:text-stone-200">
            Edit README for
            <NuxtLink
              :to="`https://github.com/${owner}/${repo}`"
              target="_blank"
              class="text-blue-500 underline transition-all hover:text-blue-600"
            >
              {{ repo }}
            </NuxtLink>
          </h1>

          <NuxtLink
            to="https://docs.codefair.io/docs/readme.html"
            target="_blank"
            class="font-semibold text-[var(--link-color)] underline transition-all hover:text-[var(--link-hover)] dark:text-indigo-300 dark:hover:text-indigo-400"
            >Need help?</NuxtLink
          >
        </div>

        <div class="border-b border-dashed py-2">
          <p class="text-base dark:text-gray-100">
            You can edit your README file here. The README file is a markdown
            file that contains information about your project. It is usually the
            first thing that users see when they visit your project on GitHub.
            Try to make it as informative and helpful as possible.
          </p>
        </div>

        <TransitionFade>
          <n-form-item
            v-show="displayReadmeEditor"
            :show-feedback="false"
            size="large"
          >
            <template #label>
              <p class="pb-1 text-base font-bold">
                Edit your README as required
                <span
                  class="text-right text-xs text-stone-800 dark:text-stone-200"
                >
                  (You can use the left panel to edit the content and right
                  panel to preview the changes)
                </span>
              </p>
            </template>

            <!-- The server cannot know the color mode, so it would send a light
                 editor that stays partly light in dark mode -->
            <ClientOnly>
              <MdEditor
                v-model="readmeContent"
                preview-theme="github"
                no-echarts
                no-mermaid
                language="en-US"
                :theme="isDark ? 'dark' : 'light'"
                :toolbars-exclude="[
                  'preview',
                  'fullscreen',
                  'save',
                  'pageFullscreen',
                  'github',
                  'catalog',
                ]"
                :show-code-row-number="true"
                :sanitize="sanitize"
              />

              <template #fallback>
                <div class="h-[500px] w-full" />
              </template>
            </ClientOnly>
          </n-form-item>
        </TransitionFade>
      </n-flex>

      <n-divider />

      <n-flex class="my-4" justify="space-between">
        <n-flex justify="start">
          <n-button
            size="large"
            color="black"
            :loading="submitLoading"
            :disabled="!readmeContent"
            @click="saveReadmeDraft"
          >
            <template #icon>
              <Icon name="material-symbols:save" />
            </template>

            Save draft
          </n-button>
        </n-flex>

        <n-button
          size="large"
          color="black"
          :disabled="!readmeContent"
          :loading="submitLoading"
          @click="saveReadmeAndPush"
        >
          <template #icon>
            <Icon name="ion:push" />
          </template>
          Save and push README to repository
        </n-button>
      </n-flex>

      <n-modal v-model:show="showSuccessModal" transform-origin="center">
        <n-card
          style="width: 600px"
          title="One more thing!"
          :bordered="false"
          size="huge"
          role="dialog"
          aria-modal="true"
          class="dark:bg-gray-600"
        >
          A pull request to update the README file has been submitted. Please
          approve the pull request to make the changes live.
          <template #footer>
            <n-flex justify="end">
              <n-button type="success" @click="navigateToPR">
                <template #icon>
                  <Icon name="icon-park-outline:success" />
                </template>
                View Pull Request
              </n-button>
            </n-flex>
          </template>
        </n-card>
      </n-modal>
    </section>
  </main>
</template>
