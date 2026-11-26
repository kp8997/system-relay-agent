import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import { Compartment, EditorState, RangeSetBuilder, type Extension } from "@codemirror/state";
import { oneDark } from "@codemirror/theme-one-dark";
import { Decoration, type DecorationSet, EditorView, keymap, lineNumbers } from "@codemirror/view";
import { useEffect, useRef } from "react";

export interface CodeMirrorViewerProps {
  value: string;
  language: string;
  editable?: boolean;
  highlightLines?: { start: number; end?: number } | null;
  onChange?: (nextValue: string) => void;
  onSaveShortcut?: () => void;
}

async function loadLanguageExtension(language: string): Promise<Extension> {
  switch (language) {
    case "typescript": {
      const mod = await import("@codemirror/lang-javascript");
      return mod.javascript({ typescript: true });
    }
    case "tsx": {
      const mod = await import("@codemirror/lang-javascript");
      return mod.javascript({ typescript: true, jsx: true });
    }
    case "jsx": {
      const mod = await import("@codemirror/lang-javascript");
      return mod.javascript({ jsx: true });
    }
    case "javascript": {
      const mod = await import("@codemirror/lang-javascript");
      return mod.javascript();
    }
    case "json": {
      const mod = await import("@codemirror/lang-json");
      return mod.json();
    }
    case "markdown": {
      const mod = await import("@codemirror/lang-markdown");
      return mod.markdown();
    }
    case "python": {
      const mod = await import("@codemirror/lang-python");
      return mod.python();
    }
    case "css": {
      const mod = await import("@codemirror/lang-css");
      return mod.css();
    }
    case "html": {
      const mod = await import("@codemirror/lang-html");
      return mod.html();
    }
    default:
      return [];
  }
}

const highlightLineDecoration = Decoration.line({ class: "cm-relay-highlight-line" });

function buildLineHighlightExtension(
  docLines: number,
  range: { start: number; end?: number } | null | undefined,
  doc: EditorState["doc"]
): DecorationSet {
  if (!range || !Number.isInteger(range.start) || range.start < 1) {
    return Decoration.none;
  }
  const clampedStart = Math.min(range.start, docLines);
  const clampedEnd = Math.min(Math.max(clampedStart, range.end ?? clampedStart), docLines);
  const builder = new RangeSetBuilder<Decoration>();
  for (let lineNum = clampedStart; lineNum <= clampedEnd; lineNum += 1) {
    const line = doc.line(lineNum);
    builder.add(line.from, line.from, highlightLineDecoration);
  }
  return builder.finish();
}

const baseTheme = EditorView.theme({
  "&": {
    height: "100%",
    fontSize: "12px",
    backgroundColor: "#111114"
  },
  ".cm-scroller": {
    fontFamily:
      'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace'
  },
  ".cm-gutters": {
    backgroundColor: "#141418",
    borderRight: "1px solid #27272a",
    color: "#71717a"
  },
  ".cm-relay-highlight-line": {
    backgroundColor: "rgba(56, 189, 248, 0.16)"
  }
});

/**
 * CodeMirror 6 editor/viewer component lazy-loaded inside `ExplorerPanel`.
 * Defaults to strict read-only unless `editable` is explicitly enabled.
 */
export function CodeMirrorViewer({
  value,
  language,
  editable = false,
  highlightLines = null,
  onChange,
  onSaveShortcut
}: CodeMirrorViewerProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  const compartmentsRef = useRef({
    editable: new Compartment(),
    language: new Compartment(),
    highlights: new Compartment(),
    updateListener: new Compartment()
  });
  const onChangeRef = useRef(onChange);
  const onSaveRef = useRef(onSaveShortcut);
  onChangeRef.current = onChange;
  onSaveRef.current = onSaveShortcut;

  useEffect(() => {
    const host = hostRef.current;
    if (!host) {
      return;
    }

    const compartments = compartmentsRef.current;
    const state = EditorState.create({
      doc: value,
      extensions: [
        lineNumbers(),
        history(),
        oneDark,
        baseTheme,
        keymap.of([
          ...defaultKeymap,
          ...historyKeymap,
          {
            key: "Mod-s",
            run: () => {
              onSaveRef.current?.();
              return true;
            }
          }
        ]),
        compartments.editable.of([
          EditorState.readOnly.of(!editable),
          EditorView.editable.of(editable)
        ]),
        compartments.language.of([]),
        compartments.highlights.of([]),
        compartments.updateListener.of(
          EditorView.updateListener.of((update) => {
            if (update.docChanged) {
              onChangeRef.current?.(update.state.doc.toString());
            }
          })
        )
      ]
    });

    const view = new EditorView({
      state,
      parent: host
    });
    viewRef.current = view;

    return () => {
      view.destroy();
      viewRef.current = null;
    };
    // Initial creation only; subsequent prop updates go through transactions/compartments.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) {
      return;
    }
    const current = view.state.doc.toString();
    if (current !== value) {
      view.dispatch({
        changes: { from: 0, to: current.length, insert: value }
      });
    }
  }, [value]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) {
      return;
    }
    view.dispatch({
      effects: compartmentsRef.current.editable.reconfigure([
        EditorState.readOnly.of(!editable),
        EditorView.editable.of(editable)
      ])
    });
  }, [editable]);

  useEffect(() => {
    let cancelled = false;
    void loadLanguageExtension(language).then((ext) => {
      if (cancelled || !viewRef.current) {
        return;
      }
      viewRef.current.dispatch({
        effects: compartmentsRef.current.language.reconfigure(ext)
      });
    });
    return () => {
      cancelled = true;
    };
  }, [language]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) {
      return;
    }
    const decorations = buildLineHighlightExtension(
      view.state.doc.lines,
      highlightLines,
      view.state.doc
    );
    const effects = [
      compartmentsRef.current.highlights.reconfigure(EditorView.decorations.of(decorations))
    ];

    if (highlightLines && highlightLines.start >= 1 && view.state.doc.lines > 0) {
      const clampedStart = Math.min(highlightLines.start, view.state.doc.lines);
      const targetPos = view.state.doc.line(clampedStart).from;
      view.dispatch({
        effects: [
          ...effects,
          EditorView.scrollIntoView(targetPos, { y: "center" })
        ]
      });
    } else {
      view.dispatch({ effects });
    }
  }, [highlightLines, value]);

  return (
    <div
      ref={hostRef}
      data-testid="codemirror-viewer"
      data-editable={editable ? "true" : "false"}
      className="h-full min-h-0 w-full overflow-hidden"
    />
  );
}

export default CodeMirrorViewer;
