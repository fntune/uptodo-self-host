export interface EditorMessage { type: "ready" | "change" | "link" | "wiki" | "height"; value?: string | number }
export interface EditorHost {
  setDocument(markdown: string, fontScale: number, expands: boolean): void;
  setEditable(editable: boolean): void;
  flush(): void;
}
declare global {
  interface Window {
    webkit?: { messageHandlers: { uptodo: { postMessage(message: EditorMessage): void } } };
    uptodoEditor: EditorHost;
    uptodoHost?: (message: EditorMessage) => void;
  }
}
