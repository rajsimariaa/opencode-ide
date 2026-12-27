import { useEffect, useRef, useState } from "react";
import { EditorState } from "@codemirror/state";
import {
  EditorView,
  keymap,
  highlightActiveLine,
  lineNumbers,
} from "@codemirror/view";
import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import { syntaxHighlighting, defaultHighlightStyle, StreamLanguage } from "@codemirror/language";
import { javascript } from "@codemirror/lang-javascript";
import { json } from "@codemirror/lang-json";
import { markdown } from "@codemirror/lang-markdown";
import { rust } from "@codemirror/legacy-modes/mode/rust";
import { python } from "@codemirror/legacy-modes/mode/python";
import { shell } from "@codemirror/legacy-modes/mode/shell";
import { yaml } from "@codemirror/legacy-modes/mode/yaml";
import { toml } from "@codemirror/legacy-modes/mode/toml";
import { css } from "@codemirror/legacy-modes/mode/css";
import { xml as htmlMode } from "@codemirror/legacy-modes/mode/xml";

import { fs } from "../lib/tauri";
import { useUi } from "../store";

const BASE_THEME = EditorView.theme({
  "&": {
    height: "100%",
    backgroundColor: "#09090b",
    color: "#e4e4e7",
    fontSize: "13px",
  },
  ".cm-content": { fontFamily: '"Cascadia Mono", Consolas, monospace' },
  ".cm-gutters": {
    backgroundColor: "#09090b",
    color: "#52525b",
    border: "none",
  },
  ".cm-activeLine": { backgroundColor: "#18181b66" },
  ".cm-activeLineGutter": { backgroundColor: "#18181b66" },
  "&.cm-focused": { outline: "none" },
});

function languageFor(path: string) {
  const ext = path.split(".").pop()?.toLowerCase() ?? "";
  switch (ext) {
    case "ts":
    case "tsx":
      return javascript({ typescript: true, jsx: ext === "tsx" });
    case "js":
    case "jsx":
      return javascript({ jsx: true });
    case "json":
      return json();
    case "md":
      return markdown();
    case "rs":
      return StreamLanguage.define(rust);
    case "py":
      return StreamLanguage.define(python);
    case "sh":
    case "bash":
    case "zsh":
      return StreamLanguage.define(shell);
    case "yml":
    case "yaml":
      return StreamLanguage.define(yaml);
    case "toml":
      return StreamLanguage.define(toml);
    case "css":
      return StreamLanguage.define(css);
    case "html":
    case "htm":
      return StreamLanguage.define(htmlMode);
    default:
      return [];
  }
}

interface EditorTabProps {
  path: string;
}

/** Read-only CodeMirror viewer for a workspace file. */
export function CodeEditor({ path }: EditorTabProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [meta, setMeta] = useState<{ binary: boolean; truncated: boolean } | null>(null);
  const workspaceRoot = useUi((s) => s.workspaceRoot);

  useEffect(() => {
    const host = hostRef.current;
    if (!host || !workspaceRoot) return;
    let disposed = false;

    fs.read(path)
      .then((file) => {
        if (disposed) return;
        setMeta({ binary: file.binary, truncated: file.truncated });
        const state = EditorState.create({
          doc: file.binary
            ? "Binary file — cannot be displayed as text."
            : file.content,
          extensions: [
            lineNumbers(),
            history(),
            highlightActiveLine(),
            keymap.of([...defaultKeymap, ...historyKeymap]),
            syntaxHighlighting(defaultHighlightStyle, { fallback: true }),
            languageFor(path),
            BASE_THEME,
            EditorView.editable.of(false),
            EditorState.readOnly.of(true),
          ],
        });
        const view = new EditorView({ state, parent: host });
        viewRef.current = view;
      })
      .catch((e) => {
        if (!disposed) setError(String(e));
      });

    return () => {
      disposed = true;
      viewRef.current?.destroy();
      viewRef.current = null;
    };
  }, [path, workspaceRoot]);

  if (error) {
    return <div className="p-4 font-mono text-sm text-red-400">{error}</div>;
  }

  return (
    <div className="flex h-full flex-col">
      {(meta?.binary || meta?.truncated) && (
        <div className="border-b border-amber-900/60 bg-amber-950/40 px-3 py-1 text-xs text-amber-300">
          {meta.binary
            ? "Binary file — showing placeholder."
            : "File truncated: too large to display fully."}
        </div>
      )}
      <div className="min-h-0 flex-1" ref={hostRef} />
    </div>
  );
}
