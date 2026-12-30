// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import type { Editor } from "@tiptap/core";
import { makeEditor, updateDocument } from "./document";

const editors: Editor[] = [];
afterEach(() => { editors.forEach(editor => editor.destroy()); editors.length = 0; });
function documentEditor(markdown: string): Editor {
  const editor = makeEditor(document.createElement("div"), () => {});
  editors.push(editor); updateDocument(editor, markdown); return editor;
}
describe("editable Markdown", () => {
  it("preserves headings, formatting, nested lists, checkboxes, tables, code and wiki links", () => {
    const input = "# Calm work\n\n**Focus** and *space*. Link [[A lasting idea]].\n\n- First\n  - Second\n\n- [ ] Read\n- [x] Think\n\n| A | B |\n| --- | --- |\n| One | Two |\n\n```swift\nlet x = 1\n```\n\n[Source](https://example.org)";
    const editor = documentEditor(input);
    const output = editor.getMarkdown();
    expect(output).toContain("[[A lasting idea]]");
    expect(output).toContain("- [x] Think");
    expect(output).toContain("```swift\nlet x = 1");
    const reopened = documentEditor(output);
    expect(reopened.getJSON()).toEqual(editor.getJSON());
    expect(editor.getHTML()).toContain("<h1>Calm work</h1>");
    expect(editor.getHTML()).toContain('data-wiki="A lasting idea"');
  });
  it("keeps edits undoable while SwiftUI echoes saved text", () => {
    const editor = documentEditor("A thought");
    editor.commands.setTextSelection(10);
    editor.commands.insertContent(" about café 🪴");
    const position = editor.state.selection.from;
    const edited = editor.getMarkdown();
    updateDocument(editor, edited);
    expect(editor.state.selection.from).toBe(position);
    expect(editor.commands.undo()).toBe(true);
    expect(editor.getText()).toBe("A thought");
    expect(editor.commands.redo()).toBe(true);
    expect(editor.getMarkdown()).toBe(edited);
  });
  it("does not emit an edit just by opening a document", () => {
    const changes: string[] = [];
    const editor = makeEditor(document.createElement("div"), text => changes.push(text)); editors.push(editor);
    updateDocument(editor, "## Original\n\n- [ ] Unchanged");
    expect(changes).toEqual([]);
    editor.commands.insertContent("New ");
    expect(changes).toHaveLength(1);
  });
  it("discards executable markup and keeps incomplete wiki text", () => {
    const editor = documentEditor('A [[draft\n\n<script>alert(1)</script>\n\n[unsafe](javascript:alert)');
    expect(editor.getText()).toContain("[[draft");
    expect(editor.getHTML()).not.toContain("<script");
    expect(editor.getHTML()).not.toContain('href="javascript:');
  });
});
