import { Editor, Node, nodeInputRule } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { Markdown } from "@tiptap/markdown";
import { TaskList, TaskItem } from "@tiptap/extension-list";
import { TableKit } from "@tiptap/extension-table";
import Image from "@tiptap/extension-image";
import { SlashCommands } from "./commands";

const WikiLink = Node.create({
  name: "wikiLink",
  group: "inline",
  inline: true,
  atom: true,
  addAttributes() { return { title: { default: "" } }; },
  parseHTML() { return [{ tag: "span[data-wiki]", getAttrs: element => ({ title: element.getAttribute("data-wiki") }) }]; },
  renderHTML({ node }) { return ["span", { "data-wiki": node.attrs.title, role: "link", tabindex: "0", title: "Open linked note", class: "wiki" }, node.attrs.title]; },
  markdownTokenizer: {
    name: "wikiLink", level: "inline", start: source => source.indexOf("[["),
    tokenize(source) {
      const match = /^\[\[([^\]\n]+)\]\]/.exec(source);
      return match ? { type: "wikiLink", raw: match[0], title: match[1] } : undefined;
    },
  },
  parseMarkdown(token) { return { type: "wikiLink", attrs: { title: token.title } }; },
  renderMarkdown(node) { return `[[${node.attrs?.title ?? ""}]]`; },
  addInputRules() { return [nodeInputRule({ find: /\[\[([^\]\n]+)\]\]$/, type: this.type, getAttributes: match => ({ title: match[1] }) })]; },
});

export function makeEditor(element: HTMLElement, onChange: (markdown: string) => void): Editor {
  return new Editor({
    element,
    extensions: [
      StarterKit.configure({ link: { openOnClick: false, protocols: ["uptodo"], autolink: true }, underline: false }),
      TaskList, TaskItem.configure({ nested: true }), TableKit, Image, WikiLink, SlashCommands,
      Markdown.configure({ markedOptions: { gfm: true, breaks: false } }),
    ],
    content: "",
    contentType: "markdown",
    editorProps: { attributes: { role: "textbox", "aria-label": "Capture content", "aria-multiline": "true", spellcheck: "true" } },
    onUpdate: ({ editor }) => onChange(editor.getMarkdown()),
  });
}

export function updateDocument(editor: Editor, markdown: string): void {
  if (editor.getMarkdown() === markdown) return;
  const position = editor.state.selection.from;
  const focused = editor.isFocused;
  editor.chain().setMeta("addToHistory", false).setContent(markdown, { contentType: "markdown", emitUpdate: false }).run();
  if (focused) editor.commands.setTextSelection(Math.min(position, editor.state.doc.content.size));
}
