// Codefair used to hand out /badge links for both the image and its target,
// so READMEs still use them. Page visits go to the DOI, images to the badge.
export default defineEventHandler((event) => {
  const { owner, repo } = event.context.params as {
    owner: string;
    repo: string;
  };

  const isPageVisit = getHeader(event, "accept")?.includes("text/html");
  const target = isPageVisit ? "/doi" : "/api/badge";

  setHeader(event, "Vary", "Accept");

  return sendRedirect(
    event,
    `${target}/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`,
  );
});
