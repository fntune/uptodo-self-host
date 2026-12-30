import { Extension } from "@tiptap/core";
import { PluginKey } from "@tiptap/pm/state";
import { closeHistory } from "@tiptap/pm/history";
import { Suggestion, exitSuggestion } from "@tiptap/suggestion";
import { createIcon } from "@uptodo/icons/dom";
import type { ChainedCommands, Editor, Range } from "@tiptap/core";
import type { SuggestionProps } from "@tiptap/suggestion";
import type { RuneIconName } from "@uptodo/icons";

interface BlockCommand {
  id: string;
  label: string;
  icon: string;
  rune?: RuneIconName;
  syntax: string;
  terms: string;
  apply(chain: ChainedCommands): ChainedCommands;
}

export const blockCommands: BlockCommand[] = [
  { id: "text", label: "Text", icon: "¶", syntax: "", terms: "paragraph normal", apply: chain => chain },
  { id: "h1", label: "Heading 1", icon: "H₁", syntax: "#", terms: "title h1", apply: chain => chain.setHeading({ level: 1 }) },
  { id: "h2", label: "Heading 2", icon: "H₂", syntax: "##", terms: "subtitle h2", apply: chain => chain.setHeading({ level: 2 }) },
  { id: "h3", label: "Heading 3", icon: "H₃", syntax: "###", terms: "h3", apply: chain => chain.setHeading({ level: 3 }) },
  { id: "bullet", label: "Bullet list", icon: "•", rune: "bullet", syntax: "-", terms: "unordered bullets", apply: chain => chain.toggleBulletList() },
  { id: "numbered", label: "Numbered list", icon: "1.", syntax: "1.", terms: "ordered numbers", apply: chain => chain.toggleOrderedList() },
  { id: "task", label: "Task list", icon: "☑", rune: "check", syntax: "[]", terms: "todo checkbox checklist", apply: chain => chain.toggleTaskList() },
  { id: "quote", label: "Quote", icon: "❞", syntax: ">", terms: "blockquote", apply: chain => chain.setBlockquote() },
  { id: "code", label: "Code block", icon: "<>", rune: "code", syntax: "```", terms: "pre formatted", apply: chain => chain.setCodeBlock() },
  { id: "divider", label: "Divider", icon: "—", rune: "divider", syntax: "---", terms: "horizontal rule separator", apply: chain => chain.setHorizontalRule() },
];

export function matchingCommands(query: string): BlockCommand[] {
  const words = query.trim().toLowerCase().split(/\s+/);
  return blockCommands.filter(command => words.every(word => `${command.label} ${command.terms}`.toLowerCase().includes(word)));
}

export function insertBlock(editor: Editor, range: Range, command: BlockCommand): boolean {
  editor.view.dispatch(closeHistory(editor.state.tr));
  const inserted = command.apply(editor.chain().deleteRange(range).clearNodes()).run();
  editor.view.dispatch(closeHistory(editor.state.tr));
  return inserted;
}

const slashKey = new PluginKey("uptodo-slash");

export const SlashCommands = Extension.create({
  name: "slashCommands",
  addProseMirrorPlugins() {
    return [Suggestion<BlockCommand, BlockCommand>({
      editor: this.editor,
      pluginKey: slashKey,
      char: "/",
      startOfLine: true,
      allowSpaces: true,
      decorationClass: "slash-query",
      decorationEmptyClass: "slash-query-empty",
      allow: ({ editor, state }) => editor.isFocused && state.selection.$from.parent.type.name === "paragraph",
      items: ({ query }) => matchingCommands(query),
      command: ({ editor, range, props }) => { insertBlock(editor, range, props); editor.commands.focus(); },
      render: () => {
        let menu: HTMLDivElement | undefined;
        let list: HTMLDivElement | undefined;
        let active = 0;
        let current: SuggestionProps<BlockCommand, BlockCommand> | undefined;
        let unmount: (() => void) | undefined;
        const id = `slash-${crypto.randomUUID()}`;

        function highlight(): void {
          if (!list || !current) return;
          Array.from(list.querySelectorAll("[role=option]")).forEach((option, index) => {
            option.setAttribute("aria-selected", String(index === active));
            if (index === active) option.scrollIntoView({ block: "nearest" });
          });
          if (current.items.length) current.editor.view.dom.setAttribute("aria-activedescendant", `${id}-${active}`);
          else current.editor.view.dom.removeAttribute("aria-activedescendant");
        }

        function render(props: SuggestionProps<BlockCommand, BlockCommand>): void {
          current = props;
          active = 0;
          if (!list) return;
          list.replaceChildren();
          props.items.forEach((command, index) => {
            const option = document.createElement("button");
            option.type = "button";
            option.role = "option";
            option.id = `${id}-${index}`;
            option.tabIndex = -1;
            option.className = "slash-option";
            const icon = document.createElement("span");
            icon.className = "slash-icon";
            icon.setAttribute("aria-hidden", "true");
            if (command.rune) icon.append(createIcon(command.rune));
            else icon.textContent = command.icon;
            const label = document.createElement("span");
            label.textContent = command.label;
            const syntax = document.createElement("kbd");
            syntax.textContent = command.syntax;
            syntax.setAttribute("aria-hidden", "true");
            option.append(icon, label, syntax);
            option.addEventListener("pointerdown", event => event.preventDefault());
            option.addEventListener("click", () => current?.command(command));
            option.addEventListener("pointermove", () => { active = index; highlight(); });
            list?.append(option);
          });
          if (!props.items.length) {
            const empty = document.createElement("p");
            empty.className = "slash-empty";
            empty.role = "status";
            empty.textContent = "No matching commands";
            list.append(empty);
          }
          highlight();
        }

        function cleanup(): void {
          const element = current?.editor.view.dom;
          element?.removeAttribute("aria-controls");
          element?.removeAttribute("aria-expanded");
          element?.removeAttribute("aria-activedescendant");
          unmount?.();
          menu?.remove();
          menu = undefined;
          list = undefined;
          current = undefined;
          unmount = undefined;
        }

        return {
          onStart: props => {
            menu = document.createElement("div");
            menu.className = "slash-menu";
            list = document.createElement("div");
            list.className = "slash-list";
            list.id = id;
            list.role = "listbox";
            list.setAttribute("aria-label", "Insert block");
            const footer = document.createElement("div");
            footer.className = "slash-footer";
            footer.textContent = "↑↓ Navigate · Enter Insert · Esc Close";
            menu.append(list, footer);
            props.editor.view.dom.setAttribute("aria-controls", id);
            props.editor.view.dom.setAttribute("aria-expanded", "true");
            render(props);
            unmount = props.mount(menu);
          },
          onUpdate: render,
          onExit: cleanup,
          onKeyDown: ({ event }) => {
            if (!current || event.isComposing) return false;
            if (event.key === "Escape") { exitSuggestion(current.editor.view, slashKey); return true; }
            if (event.key === "ArrowDown" || event.key === "ArrowUp") {
              if (current.items.length) active = (active + (event.key === "ArrowDown" ? 1 : -1) + current.items.length) % current.items.length;
              highlight();
              return true;
            }
            if (event.key === "Enter" && current.items[active]) { current.command(current.items[active]); return true; }
            if (event.key === "Tab") exitSuggestion(current.editor.view, slashKey);
            return false;
          },
        };
      },
    })];
  },
});
