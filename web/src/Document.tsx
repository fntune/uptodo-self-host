import { useEffect, useLayoutEffect, useRef } from "react";
import type { EditorMessage } from "@uptodo/editor/host";

interface Props { body: string; readOnly: boolean; onChange(body: string): void; onWiki(title: string): void }
export function Document({ body, readOnly, onChange, onWiki }: Props) {
  const frame = useRef<HTMLIFrameElement>(null);
  const callbacks = useRef({ body, readOnly, onChange, onWiki }); callbacks.current = { body, readOnly, onChange, onWiki };
  useEffect(() => { frame.current?.contentWindow?.uptodoEditor?.setDocument(body, 1, false); }, [body]);
  function setEditable(editable: boolean) {
    const editor = frame.current?.contentWindow?.uptodoEditor;
    if (typeof editor?.setEditable === "function") editor.setEditable(editable);
  }
  useLayoutEffect(() => { setEditable(!readOnly); }, [readOnly]);
  function loaded() {
    const host = frame.current?.contentWindow; if (!host?.uptodoEditor) return;
    host.uptodoHost = (message: EditorMessage) => {
      if (message.type === "change" && typeof message.value === "string" && !callbacks.current.readOnly) callbacks.current.onChange(message.value);
      if (message.type === "wiki" && typeof message.value === "string") callbacks.current.onWiki(message.value);
      if (message.type === "link" && typeof message.value === "string" && /^(https?:|mailto:|uptodo:)/i.test(message.value)) window.open(message.value, "_blank", "noopener,noreferrer");
    };
    host.uptodoEditor.setDocument(callbacks.current.body, 1, false);
    setEditable(!callbacks.current.readOnly);
  }
  return <iframe ref={frame} src="/editor/index.html" title="Document editor" inert={readOnly} onLoad={loaded} className="document" />;
}
