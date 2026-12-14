/**
 * Raw HTML rendered in rich mode.
 *
 * remark gives every HTML tag its own `html` node: a block like
 * `<div align="center">…</div>` is one node (wrapped in a paragraph by
 * Milkdown), but inline markup such as `<kbd>Ctrl</kbd>` arrives as an open
 * tag, text, and a close tag. A remark plugin folds each inline open/close
 * pair into one `html` node holding the exact source between them, so it can
 * render as a unit and is written back byte for byte.
 *
 * The node view shows the HTML sanitized (no scripts, handlers or styles that
 * could reach the app). Clicking it opens its source for editing; ⌘/Ctrl-Enter
 * or leaving the field applies the edit, Escape discards it. Comments and tags
 * that render nothing (an unpaired `<span>`) still show as dimmed source.
 */

import DOMPurify from "dompurify";
import type { Node as MdNode } from "@milkdown/transformer";
import { NodeSelection, TextSelection } from "@milkdown/kit/prose/state";
import { InitReady, nodesCtx, remarkPluginsCtx } from "@milkdown/kit/core";
import type { MilkdownPlugin } from "@milkdown/kit/ctx";
import { htmlSchema } from "@milkdown/kit/preset/commonmark";
import type { RemarkPlugin } from "@milkdown/transformer";
import { $view } from "@milkdown/kit/utils";

type Parent = MdNode & { children: MdNode[] };
type Html = MdNode & { value: string };

const OPEN_TAG = /^<([a-z][\w-]*)(?:\s[^>]*)?>$/i;
const VOID = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "source",
  "track",
  "wbr",
]);
/** Containers whose children are blocks; only phrasing content is folded. */
const BLOCK_PARENTS = new Set([
  "root",
  "blockquote",
  "listItem",
  "list",
  "table",
  "tableRow",
  "details",
]);

const tagName = (node: MdNode, re: RegExp): string | undefined => {
  if (node.type !== "html") return undefined;
  return re.exec(String((node as Html).value).trim())?.[1]?.toLowerCase();
};

/** Folds `<tag>…</tag>` runs among `children` into single html nodes. */
function foldInline(children: MdNode[], source: string): MdNode[] {
  const out: MdNode[] = [];
  for (let i = 0; i < children.length; i++) {
    const child = children[i];
    const name = tagName(child, OPEN_TAG);
    if (!name || VOID.has(name) || /\/>$/.test(String((child as Html).value))) {
      out.push(child);
      continue;
    }
    const openRe = new RegExp(`^<${name}(?:\\s[^>]*)?>$`, "i");
    const closeRe = new RegExp(`^</${name}\\s*>$`, "i");
    let depth = 1;
    let end = i + 1;
    for (; end < children.length; end++) {
      const node = children[end];
      if (node.type !== "html") continue;
      const value = String((node as Html).value).trim();
      if (openRe.test(value)) depth++;
      else if (closeRe.test(value) && --depth === 0) break;
    }
    const start = child.position?.start.offset;
    const stop = children[end]?.position?.end.offset;
    if (depth !== 0 || start === undefined || stop === undefined) {
      out.push(child);
      continue;
    }
    out.push({
      type: "html",
      value: source.slice(start, stop),
      position: { start: child.position!.start, end: children[end].position!.end },
    } as MdNode);
    i = end;
  }
  return out;
}

/**
 * Milkdown deletes every `<br>` html node (it reads them as empty-paragraph
 * placeholders), which loses a `<br>` inside a line of text. Those get their
 * own mdast type, which the html schema below also accepts.
 */
const PROTECTED = "gmdHtml";
const BR = /^<br\s*\/?>$/i;

function walk(node: MdNode, source: string) {
  const parent = node as Partial<Parent>;
  if (!parent.children) return;
  if (!BLOCK_PARENTS.has(node.type)) {
    parent.children = foldInline(parent.children, source);
    if (parent.children.length > 1) {
      for (const child of parent.children) {
        if (child.type === "html" && BR.test(String((child as Html).value).trim())) {
          (child as { type: string }).type = PROTECTED;
        }
      }
    }
  }
  for (const child of parent.children) walk(child, source);
}

/** Runs before Milkdown's own remark plugins (unlike `$remark`, which appends). */
export const remarkInlineHtml: MilkdownPlugin = (ctx) => async () => {
  await ctx.wait(InitReady);
  const entry = {
    plugin: () => (tree: MdNode, file: { value?: unknown }) =>
      walk(tree, String(file?.value ?? "")),
    options: {},
  } as unknown as RemarkPlugin;
  ctx.update(remarkPluginsCtx, (plugins) => [entry, ...plugins]);
  return () => ctx.update(remarkPluginsCtx, (plugins) => plugins.filter((p) => p !== entry));
};

/** Lets the html node parse the protected type too. Used after the preset. */
const acceptProtected: MilkdownPlugin = (ctx) => () => {
  ctx.update(nodesCtx, (nodes) =>
    nodes.map(([id, spec]) =>
      id !== "html"
        ? [id, spec]
        : [
            id,
            {
              ...spec,
              parseMarkdown: {
                ...spec.parseMarkdown,
                match: (node) => node.type === PROTECTED || spec.parseMarkdown.match(node),
              },
            },
          ],
    ),
  );
};

const PURIFY = {
  FORBID_TAGS: ["style", "form", "input", "button", "textarea", "select", "option"],
  FORBID_ATTR: ["id", "contenteditable", "tabindex", "autofocus"],
};

const UNSAFE_TAGS =
  "script, style, iframe, frame, object, embed, link, meta, base, form, input, button, textarea, select";

/** Sanitized HTML for `value`, or null when it would render nothing visible. */
export function renderHtml(
  value: string,
  resolveImage: (src: string) => string,
): DocumentFragment | null {
  const fragment = DOMPurify.sanitize(value, {
    ...PURIFY,
    RETURN_DOM_FRAGMENT: true,
  }) as DocumentFragment | null;
  if (!fragment) return null;
  // Belt and braces in case the sanitizer is bypassed or unsupported.
  for (const el of fragment.querySelectorAll(UNSAFE_TAGS)) el.remove();
  for (const el of fragment.querySelectorAll("*")) {
    for (const attr of [...el.attributes]) {
      const name = attr.name.toLowerCase();
      if (
        name.startsWith("on") ||
        (/^(href|src|xlink:href|action|formaction)$/.test(name) &&
          /^\s*(javascript|vbscript|data:text\/html)/i.test(attr.value))
      ) {
        el.removeAttribute(attr.name);
      }
    }
  }
  for (const img of fragment.querySelectorAll("img[src]")) {
    img.setAttribute("src", resolveImage(img.getAttribute("src")!));
  }
  const visible =
    (fragment.textContent ?? "").trim() !== "" ||
    fragment.querySelector("img, br, hr, svg, video, audio, picture, table") !== null;
  return visible ? fragment : null;
}

export function htmlView(resolveImage: (src: string) => string) {
  return $view(htmlSchema.node, () => (initialNode, view, getPos) => {
    let node = initialNode;
    let editing = false;
    const dom = document.createElement("span");
    dom.className = "gmd-html";
    const rendered = document.createElement("span");
    rendered.className = "gmd-html-render";
    const source = document.createElement("textarea");
    source.className = "gmd-html-source";
    source.spellcheck = false;
    source.rows = 1;
    dom.append(rendered);

    const render = () => {
      const value = node.attrs.value as string;
      const fragment = renderHtml(value, resolveImage);
      rendered.replaceChildren(fragment ?? document.createTextNode(value));
      dom.classList.toggle("gmd-html-raw", !fragment);
      const pos = getPos();
      const parent = pos === undefined ? null : view.state.doc.resolve(pos).parent;
      dom.classList.toggle(
        "gmd-html-block",
        parent?.childCount === 1 && parent.type.name === "paragraph",
      );
    };
    render();

    const fit = () => {
      source.style.height = "auto";
      source.style.height = `${source.scrollHeight}px`;
    };

    const open = () => {
      if (editing) return;
      editing = true;
      source.value = node.attrs.value as string;
      dom.classList.add("gmd-html-editing");
      dom.replaceChildren(source);
      fit();
      source.focus();
    };

    const close = (commit: boolean) => {
      if (!editing) return;
      editing = false;
      dom.classList.remove("gmd-html-editing");
      dom.replaceChildren(rendered);
      const pos = getPos();
      if (pos === undefined) return;
      const value = source.value;
      let tr = view.state.tr;
      if (commit && value !== node.attrs.value) {
        tr = value.trim()
          ? tr.setNodeMarkup(pos, undefined, { value })
          : tr.delete(pos, pos + node.nodeSize);
      }
      const after = tr.mapping.map(pos + node.nodeSize);
      tr.setSelection(TextSelection.near(tr.doc.resolve(Math.min(after, tr.doc.content.size))));
      view.dispatch(tr);
      view.focus();
    };

    dom.addEventListener("click", (event) => {
      // ⌘/Ctrl-click follows links (handled by the window); plain click edits.
      if ((event.metaKey || event.ctrlKey) && (event.target as Element).closest("a")) return;
      if (editing) return;
      event.preventDefault();
      const pos = getPos();
      if (pos !== undefined) {
        view.dispatch(view.state.tr.setSelection(NodeSelection.create(view.state.doc, pos)));
      }
      open();
    });
    source.addEventListener("input", fit);
    source.addEventListener("blur", () => close(true));
    source.addEventListener("keydown", (event) => {
      event.stopPropagation();
      if (event.key === "Escape") {
        event.preventDefault();
        close(false);
      } else if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
        event.preventDefault();
        close(true);
      }
    });

    return {
      dom,
      update: (updated) => {
        if (updated.type !== initialNode.type) return false;
        node = updated;
        if (!editing) render();
        return true;
      },
      selectNode: () => dom.classList.add("ProseMirror-selectednode"),
      deselectNode: () => dom.classList.remove("ProseMirror-selectednode"),
      stopEvent: (event) => editing && source.contains(event.target as Node),
      ignoreMutation: () => true,
      destroy: () => {
        editing = false;
      },
    };
  });
}

export const html = (resolveImage: (src: string) => string) =>
  [acceptProtected, remarkInlineHtml, htmlView(resolveImage)].flat();
