import sanitizeHtml from "sanitize-html";

interface MarkdownSanitizerOptions {
  /** Hostname Codefair runs on, so repository content cannot call its API. */
  appHostname: string;
  owner: string;
  /** Where the file is in the repository. Leave out for the top folder. */
  path?: string;
  repo: string;
}

// Only the classes the preview styles need. Allowing every md-editor class would
// let a README use the full screen and pop-up styles to cover the page.
const PREVIEW_CLASSES = [
  "contains-task-list",
  "hljs-*",
  "language-*",
  "md-editor-admonition",
  "md-editor-admonition-*",
  "md-editor-code",
  "md-editor-code-*",
  "md-editor-collapse-tips",
  "md-editor-copy-button",
  "task-list-item",
  "task-list-item-checkbox",
];

// KaTeX output is reduced to MathML, which browsers draw without KaTeX's inline
// styles. Leaves out the tags that can hold HTML, such as annotation-xml.
const MATH_TAGS = [
  "math",
  "menclose",
  "mfrac",
  "mi",
  "mn",
  "mo",
  "mover",
  "mpadded",
  "mroot",
  "mrow",
  "mspace",
  "msqrt",
  "mstyle",
  "msub",
  "msubsup",
  "msup",
  "mtable",
  "mtd",
  "mtext",
  "mtr",
  "munder",
  "munderover",
  "semantics",
];

const ALIGNED_TAGS = ["div", "h1", "h2", "h3", "h4", "h5", "h6", "p"];
// Codefair hands out /badge links, and /api/badge serves the image
const CODEFAIR_BADGE_PATH = /^(?:\/api)?\/badge\/[\w.-]+\/[\w.-]+$/;

/**
 * Finds where an image in the Markdown should load from.
 * @param src - The address written in the Markdown.
 * @returns A full address, or undefined when the image must not load.
 */
function resolveImageSource(
  src: string | undefined,
  { appHostname, owner, path = "", repo }: MarkdownSanitizerOptions,
) {
  if (!src) return undefined;

  try {
    // Relative paths point at files in the repository, not at Codefair
    const isRootPath = /^\/(?![/\\])/.test(src);
    const root = `https://raw.githubusercontent.com/${owner}/${repo}/HEAD/`;
    const url = isRootPath
      ? new URL(src.slice(1), root)
      : new URL(src, new URL(path, root));

    // Plain http could reach services on the reader's own network
    if (url.protocol === "http:") url.protocol = "https:";
    if (url.protocol !== "https:") return undefined;

    // An image request to Codefair carries the user's session, and some GET
    // routes start work. Only the public badge is safe to load.
    if (
      url.hostname.replace(/\.$/, "") === appHostname &&
      !CODEFAIR_BADGE_PATH.test(url.pathname)
    ) {
      return undefined;
    }

    return url.href;
  } catch {
    return undefined;
  }
}

/**
 * Builds the sanitizer for the Markdown editor's preview. It keeps what the
 * preview needs to look right and removes everything that could run code.
 * @param options - The repository being edited and the host Codefair runs on.
 * @returns A function that takes rendered Markdown and returns safe HTML.
 */
export function createMarkdownSanitizer(options: MarkdownSanitizerOptions) {
  const alignedAttributes = Object.fromEntries(
    ALIGNED_TAGS.map((tag) => [tag, ["align"]]),
  );

  const config: sanitizeHtml.IOptions = {
    allowedAttributes: {
      ...alignedAttributes,
      // data-line keeps the two panels scrolling together
      "*": ["aria-hidden", "data-line"],
      a: ["href", "name", "target", "title"],
      details: ["open"],
      img: ["align", "alt", "height", "src", "title", "width"],
      input: ["checked", "disabled", "type"],
      math: ["display"],
      menclose: ["notation"],
      mi: ["mathvariant"],
      mo: ["fence", "separator", "stretchy"],
      mspace: ["width"],
      mstyle: ["displaystyle", "scriptlevel"],
      ol: ["start"],
      // data-tips is the copy button's label, rn-wrapper holds line numbers
      span: ["data-tips", "rn-wrapper"],
      table: ["align"],
      td: ["align", "colspan", "rowspan", "style"],
      th: ["align", "colspan", "rowspan", "style"],
    },
    allowedClasses: { "*": PREVIEW_CLASSES },
    allowedStyles: { "*": { "text-align": [/^(left|center|right)$/] } },
    allowedTags: [
      ...sanitizeHtml.defaults.allowedTags,
      ...MATH_TAGS,
      "del",
      "details",
      "img",
      "input",
      "ins",
      "summary",
    ],
    // Only task list checkboxes, never a form field
    exclusiveFilter: (frame) =>
      frame.tag === "input" && frame.attribs.type !== "checkbox",
    // The defaults, plus the formula's source, which would show up as extra text
    nonTextTags: [
      "annotation",
      "noscript",
      "option",
      "script",
      "style",
      "textarea",
      "xmp",
    ],
    transformTags: {
      img: (tagName, { src, ...attribs }) => {
        const source = resolveImageSource(src, options);
        return {
          attribs: source ? { ...attribs, src: source } : attribs,
          tagName,
        };
      },
      input: (tagName, attribs) => ({
        attribs: { ...attribs, disabled: "" },
        tagName,
      }),
      // KaTeX writes each formula twice. Drop the styled copy with its text by
      // treating it like the formula's source.
      span: (tagName, attribs) => ({
        attribs,
        tagName: attribs.class === "katex-html" ? "annotation" : tagName,
      }),
    },
  };

  return (html: string) => sanitizeHtml(html, config);
}
