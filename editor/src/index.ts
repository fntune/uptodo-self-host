import { createIcon } from "@uptodo/icons/dom";
import type { RuneIconName } from "@uptodo/icons";
import type { EditorMessage } from "./host";
import { makeEditor, updateDocument } from "./document";

const root = document.getElementById("editor");
if (!root) throw new Error("Editor root missing");
function send(message: EditorMessage): void { if (window.webkit) window.webkit.messageHandlers.uptodo.postMessage(message);
  else window.uptodoHost?.(message); }
const editor = makeEditor(root, markdown => send({ type: "change", value: markdown }));
const form = document.querySelector<HTMLFormElement>("#link-form")!;
const address = document.querySelector<HTMLInputElement>("#link-url")!;
function openLink(): void {
  const node = editor.state.selection.$from.nodeAfter;
  if (node?.type.name === "wikiLink") send({ type: "wiki", value: String(node.attrs.title) });
  else {
    const href: unknown = editor.getAttributes("link").href;
    if (typeof href === "string") send({ type: "link", value: href });
  }
}
const actions: Record<string, () => void> = {
  paragraph: () => { editor.chain().focus().setParagraph().run(); },
  heading: () => { editor.chain().focus().toggleHeading({ level: 2 }).run(); },
  bold: () => { editor.chain().focus().toggleBold().run(); },
  italic: () => { editor.chain().focus().toggleItalic().run(); },
  bullet: () => { editor.chain().focus().toggleBulletList().run(); },
  task: () => { editor.chain().focus().toggleTaskList().run(); },
  quote: () => { editor.chain().focus().toggleBlockquote().run(); },
  code: () => { editor.chain().focus().toggleCodeBlock().run(); },
  link: () => { address.value = String(editor.getAttributes("link").href ?? ""); form.hidden = false; address.focus(); },
  open: openLink,
};
const toolbarIcons: Partial<Record<string, RuneIconName>> = { bullet: "bullet", task: "check", code: "code", link: "link", open: "external" };
document.querySelectorAll<HTMLButtonElement>("[data-action]").forEach(button => {
  const icon = toolbarIcons[button.dataset.action ?? ""];
  if (icon) button.replaceChildren(createIcon(icon));
  button.addEventListener("mousedown", event => event.preventDefault());
  button.addEventListener("click", () => actions[button.dataset.action ?? ""]?.());
});
form.addEventListener("submit", event => {
  event.preventDefault();
  const href = address.value.trim();
  if (!/^(https?:|mailto:|uptodo:)/i.test(href)) return;
  editor.chain().focus().extendMarkRange("link").setLink({ href }).run(); form.hidden = true;
});
document.getElementById("remove-link")!.addEventListener("click", () => { editor.chain().focus().extendMarkRange("link").unsetLink().run(); form.hidden = true; });
document.getElementById("cancel-link")!.addEventListener("click", () => { form.hidden = true; editor.commands.focus(); });
root.addEventListener("click", event => {
  if (!(event.target instanceof Element)) return;
  const wiki = event.target.closest<HTMLElement>("[data-wiki]");
  if (wiki) { event.preventDefault(); send({ type: "wiki", value: wiki.dataset.wiki }); return; }
  const link = event.target.closest<HTMLAnchorElement>("a");
  if (link) { event.preventDefault(); if (event.metaKey || event.ctrlKey) send({ type: "link", value: link.getAttribute("href") ?? "" }); }
});
root.addEventListener("keydown", event => {
  if (event.key === "Enter" && event.target instanceof HTMLElement && event.target.dataset.wiki) {
    event.preventDefault(); send({ type: "wiki", value: event.target.dataset.wiki });
  }
});
editor.on("transaction", () => {
  const active: Record<string, boolean> = { heading: editor.isActive("heading"), bold: editor.isActive("bold"), italic: editor.isActive("italic"), bullet: editor.isActive("bulletList"), task: editor.isActive("taskList"), quote: editor.isActive("blockquote"), code: editor.isActive("codeBlock"), link: editor.isActive("link") };
  for (const [action, value] of Object.entries(active)) document.querySelector(`[data-action=${action}]`)?.setAttribute("aria-pressed", String(value));
  const open = document.querySelector<HTMLButtonElement>("[data-action=open]")!;
  open.disabled = !editor.isActive("link") && editor.state.selection.$from.nodeAfter?.type.name !== "wikiLink";
});
new ResizeObserver(() => send({ type: "height", value: root.scrollHeight + (document.querySelector("nav")?.clientHeight ?? 50) + 2 })).observe(root);
window.uptodoEditor = {
  setDocument(markdown, fontScale, expands) { updateDocument(editor, markdown); document.documentElement.style.fontSize = `${15 * Math.max(1, Math.min(2.5, fontScale))}px`; editor.view.dom.style.minHeight = expands ? "240px" : "calc(100vh - 50px)"; },
  setEditable(editable) { editor.setEditable(editable, false); },
  flush() { send({ type: "change", value: editor.getMarkdown() }); },
};
send({ type: "ready" });
