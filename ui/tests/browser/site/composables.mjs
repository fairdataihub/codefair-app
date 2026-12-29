import { ref } from "vue";

export const definePageMeta = () => {};
export const useRoute = () => ({
  params: { owner: "fixture-owner", repo: "fixture-repository" },
  query: {},
});
export const useUser = () => ({ username: "fixture-user" });
export const useRequestHeaders = () => ({});
export const useRouter = () => ({ replace: async () => {} });
export const navigateTo = async () => {};
export const reloadNuxtApp = () => location.reload();
export const createError = (error) => new Error(String(error));
export const useLogwatch = () => ({ error() {}, warn() {} });
export const push = { error() {}, success() {} };
export const useMaintenance = () => ({
  messageFor: () => null,
  zenodo: ref({ off: "Zenodo is paused in this isolated fixture." }),
});

export async function $fetch(url, options = {}) {
  const response = await fetch(url, options);
  if (!response.ok) throw new Error(`Fixture HTTP ${response.status}`);
  return options.responseType === "text" ? response.text() : response.json();
}

export async function useFetch(url, options) {
  return { data: ref(await $fetch(url, options)), error: ref(null) };
}
