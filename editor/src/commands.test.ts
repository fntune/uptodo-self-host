// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import type { Editor } from "@tiptap/core";
import { makeEditor, updateDocument } from "./document";
import { blockCommands, insertBlock, matchingCommands } from "./commands";

const editors: Editor[] = [];
afterEach(() => { editors.forEach(editor => editor.destroy()); editors.length = 0; });

describe("slash commands", () => {
  it.each([
    ["text", "paragraph"], ["h1", "heading"], ["h2", "heading"], ["h3", "heading"],
    ["bullet", "bulletList"], ["numbered", "orderedList"], ["task", "taskList"],
    ["quote", "blockquote"], ["code", "codeBlock"], ["divider", "horizontalRule"],
  ])("inserts %s without changing the preceding note and remains undoable", (id, type) => {
    const editor = makeEditor(document.createElement("div"), () => {});
    editors.push(editor);
    updateDocument(editor, `Keep **this** [[source]].\n\n/${id}`);
    const original = editor.getJSON();
    editor.commands.setTextSelection(editor.state.doc.content.size - 1);
    const to = editor.state.selection.from;
    const command = blockCommands.find(command => command.id === id);
    if (!command) throw new Error("Missing command");
    expect(insertBlock(editor, { from: to - id.length - 1, to }, command)).toBe(true);
    expect(editor.state.doc.child(1).type.name).toBe(type);
    if (id.startsWith("h")) expect(editor.state.doc.child(1).attrs.level).toBe(Number(id.slice(1)));
    expect(editor.getMarkdown()).toContain("Keep **this** [[source]].");
    expect(editor.getText()).not.toContain(`/${id}`);
    expect(editor.commands.undo()).toBe(true);
    expect(editor.getJSON()).toEqual(original);
  });

  it("filters labels and aliases without matching unrelated commands", () => {
    expect(matchingCommands("heading").map(command => command.id)).toEqual(["h1", "h2", "h3"]);
    expect(matchingCommands("HEADING 2").map(command => command.id)).toEqual(["h2"]);
    expect(matchingCommands("todo").map(command => command.id)).toEqual(["task"]);
    expect(matchingCommands("no-such-command")).toEqual([]);
  });

  it("keeps choosing a command separate from typing its query in undo history", () => {
    const editor = makeEditor(document.createElement("div"), () => {});
    editors.push(editor);
    updateDocument(editor, "/");
    editor.commands.setTextSelection(2);
    editor.commands.insertContent("heading");
    const original = editor.getJSON();
    const command = matchingCommands("heading")[1];
    insertBlock(editor, { from: 1, to: 9 }, command);
    expect(editor.isActive("heading", { level: 2 })).toBe(true);
    expect(editor.commands.undo()).toBe(true);
    expect(editor.getJSON()).toEqual(original);
  });
});
