import { afterEach, describe, expect, test } from "vitest";
import { editorViewCtx } from "@milkdown/kit/core";
import { createEditor, type Editor, reserialize, resolveStyle } from "../src/editor";
import { renderHtml } from "../src/html";
import { detectStyle } from "../src/markdown";
import { DEFAULT_SETTINGS } from "../src/settings";

const editors: Editor[] = [];
afterEach(async () => {
  for (const editor of editors.splice(0)) await editor.destroy();
  document.body.innerHTML = "";
});

async function open(body: string, resolveImage?: (src: string) => string): Promise<Editor> {
  const root = document.createElement("div");
  document.body.appendChild(root);
  const editor = await createEditor({
    root,
    markdown: body,
    settings: DEFAULT_SETTINGS.editor,
    style: resolveStyle(DEFAULT_SETTINGS.editor, detectStyle(body)),
    resolveImage,
  });
  editors.push(editor);
  return editor;
}

const htmlValues = (editor: Editor) =>
  editor.editor.action((ctx) => {
    const values: string[] = [];
    ctx.get(editorViewCtx).state.doc.descendants((node) => {
      if (node.type.name === "html") values.push(node.attrs.value);
    });
    return values;
  });

describe("html", () => {
  test("inline tag pairs fold into one node with their exact source", async () => {
    const md = "Press <kbd>Ctrl</kbd>+<kbd>snake_case</kbd> and H<sub>2</sub>O.\n";
    const editor = await open(md);
    expect(htmlValues(editor)).toEqual([
      "<kbd>Ctrl</kbd>",
      "<kbd>snake_case</kbd>",
      "<sub>2</sub>",
    ]);
    expect(reserialize(editor, md)).toBe(md);
  });

  test("nested same-name tags pair correctly", async () => {
    const md = "a <span>x <span>y</span> z</span> b\n";
    const editor = await open(md);
    expect(htmlValues(editor)).toEqual(["<span>x <span>y</span> z</span>"]);
  });

  test("void and unpaired tags stay separate", async () => {
    const md = "line<br>next <span>open only\n";
    const editor = await open(md);
    expect(htmlValues(editor)).toEqual(["<br>", "<span>"]);
    expect(reserialize(editor, md)).toBe(md);
  });

  test("block html round-trips and renders", async () => {
    const md = '<div align="center">\n  <img src="logo.png" width="80">\n</div>\n\ntext\n';
    const editor = await open(md, (src) => `asset://${src}`);
    expect(reserialize(editor, md)).toBe(md);
    const el = document.querySelector(".gmd-html");
    expect(el?.classList.contains("gmd-html-block")).toBe(true);
    expect(el?.querySelector("img")?.getAttribute("src")).toBe("asset://logo.png");
  });

  test("details blocks still fold", async () => {
    const md = "<details>\n<summary>T</summary>\n\nBody <kbd>K</kbd>\n\n</details>\n";
    const editor = await open(md);
    expect(document.querySelector("details.gmd-details")).not.toBeNull();
    expect(reserialize(editor, md)).toBe(md);
  });

  test("sanitizes scripts and handlers; comments render as source", () => {
    const frag = renderHtml('<b onclick="x()">hi</b><script>alert(1)</script>', (s) => s)!;
    const div = document.createElement("div");
    div.append(frag);
    expect(div.textContent).toBe("hi");
    expect(div.querySelector("script, [onclick]")).toBeNull();
    expect(renderHtml("<!-- note -->", (s) => s)).toBeNull();
  });
});
