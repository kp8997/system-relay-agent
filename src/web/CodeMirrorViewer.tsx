import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { HighlightStyle, StreamLanguage, syntaxHighlighting } from "@codemirror/language";
import { Compartment, EditorState, RangeSetBuilder, type Extension } from "@codemirror/state";
import {
  Decoration,
  type DecorationSet,
  EditorView,
  keymap,
  lineNumbers,
  placeholder as placeholderExtension
} from "@codemirror/view";
import { tags } from "@lezer/highlight";
import { useEffect, useRef } from "react";

export interface CodeMirrorViewerProps {
  value: string;
  language: string;
  editable?: boolean;
  highlightLines?: { start: number; end?: number } | null;
  onChange?: (nextValue: string) => void;
  onSaveShortcut?: () => void;
  /** Accessible name for the editing surface. */
  ariaLabel?: string;
  placeholder?: string;
  /** Soft-wrap long lines (prose editing). Off by default, as for code. */
  lineWrapping?: boolean;
  /** Line-number gutter. On by default, as for code. */
  showLineNumbers?: boolean;
  /** Extra classes for the host element (sizing, border). */
  className?: string;
  /** Receives the live view so a parent can insert text at the cursor. */
  editorRef?: { current: EditorView | null };
  /** Called with image files pasted or dropped onto the editor; the browser default is skipped. */
  onImageFiles?: (files: File[]) => void;
}

function imageFilesOf(list: FileList | null | undefined): File[] {
  return Array.from(list ?? []).filter((file) => file.type.startsWith("image/"));
}

export async function loadLanguageExtension(language: string): Promise<Extension> {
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
    case "ruby": {
      const mod = await import("@codemirror/legacy-modes/mode/ruby");
      return StreamLanguage.define(mod.ruby);
    }
    case "yaml": {
      const mod = await import("@codemirror/legacy-modes/mode/yaml");
      return StreamLanguage.define(mod.yaml);
    }
    case "sql": {
      const mod = await import("@codemirror/legacy-modes/mode/sql");
      return StreamLanguage.define(mod.standardSQL);
    }
    case "shell": {
      const mod = await import("@codemirror/legacy-modes/mode/shell");
      return StreamLanguage.define(mod.shell);
    }
    case "go": {
      const mod = await import("@codemirror/legacy-modes/mode/go");
      return StreamLanguage.define(mod.go);
    }
    case "rust": {
      const mod = await import("@codemirror/legacy-modes/mode/rust");
      return StreamLanguage.define(mod.rust);
    }
    case "dockerfile": {
      const mod = await import("@codemirror/legacy-modes/mode/dockerfile");
      return StreamLanguage.define(mod.dockerFile);
    }
    case "toml": {
      const mod = await import("@codemirror/legacy-modes/mode/toml");
      return StreamLanguage.define(mod.toml);
    }
    case "diff": {
      const mod = await import("@codemirror/legacy-modes/mode/diff");
      return StreamLanguage.define(mod.diff);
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

const relayHighContrastDarkTheme = EditorView.theme(
  {
    "&": {
      height: "100%",
      fontSize: "13px",
      backgroundColor: "#0e1015",
      color: "#e6edf3"
    },
    ".cm-scroller": {
      fontFamily:
        'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace',
      lineHeight: "1.6"
    },
    ".cm-content": {
      caretColor: "#38bdf8",
      padding: "10px 0"
    },
    ".cm-cursor, .cm-dropCursor": {
      borderLeftColor: "#38bdf8"
    },
    "&.cm-focused .cm-selectionBackground, .cm-selectionBackground, ::selection": {
      backgroundColor: "rgba(56, 189, 248, 0.28)"
    },
    ".cm-gutters": {
      backgroundColor: "#12141b",
      borderRight: "1px solid #27272a",
      color: "#8e96a8",
      userSelect: "none"
    },
    ".cm-activeLineGutter": {
      backgroundColor: "rgba(56, 189, 248, 0.09)",
      color: "#f4f4f5"
    },
    ".cm-activeLine": {
      backgroundColor: "rgba(255, 255, 255, 0.03)"
    },
    ".cm-relay-highlight-line": {
      backgroundColor: "rgba(56, 189, 248, 0.18)",
      boxShadow: "inset 2px 0 0 #38bdf8"
    }
  },
  { dark: true }
);

const relayDarkPlusHighlightStyle = HighlightStyle.define([
  { tag: [tags.keyword, tags.controlKeyword, tags.moduleKeyword, tags.operatorKeyword], color: "#ff7b72" },
  { tag: [tags.string, tags.special(tags.string), tags.regexp], color: "#98c379" },
  { tag: [tags.function(tags.variableName), tags.function(tags.propertyName), tags.labelName], color: "#79c0ff" },
  { tag: [tags.typeName, tags.className, tags.namespace, tags.macroName], color: "#e5c07b" },
  { tag: [tags.atom, tags.bool, tags.constant(tags.variableName), tags.self], color: "#ffa657" },
  { tag: [tags.number, tags.integer, tags.float], color: "#f2cc60" },
  { tag: [tags.comment, tags.lineComment, tags.blockComment, tags.docComment], color: "#8b949e", fontStyle: "italic" },
  { tag: [tags.propertyName, tags.attributeName], color: "#a5d6ff" },
  { tag: [tags.operator, tags.punctuation, tags.separator, tags.bracket], color: "#7dd3fc" },
  { tag: [tags.tagName], color: "#ff7b72" },
  { tag: [tags.heading], color: "#79c0ff", fontWeight: "bold" },
  { tag: [tags.inserted], color: "#7ee787" },
  { tag: [tags.deleted], color: "#ffa198" }
]);

/**
 * High-contrast VS Code Dark+ CodeMirror 6 editor/viewer with lazy language
 * extensions (`@codemirror/lang-*` + `@codemirror/legacy-modes`).
 */
export function CodeMirrorViewer({
  value,
  language,
  editable = false,
  highlightLines = null,
  onChange,
  onSaveShortcut,
  ariaLabel,
  placeholder,
  lineWrapping = false,
  showLineNumbers = true,
  className = "",
  editorRef,
  onImageFiles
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
  const prevEditableRef = useRef(editable);
  onChangeRef.current = onChange;
  onSaveRef.current = onSaveShortcut;
  const onImageFilesRef = useRef(onImageFiles);
  onImageFilesRef.current = onImageFiles;

  useEffect(() => {
    const host = hostRef.current;
    if (!host) {
      return;
    }

    const compartments = compartmentsRef.current;
    const state = EditorState.create({
      doc: value,
      extensions: [
        ...(showLineNumbers ? [lineNumbers()] : []),
        ...(lineWrapping ? [EditorView.lineWrapping] : []),
        ...(placeholder ? [placeholderExtension(placeholder)] : []),
        EditorView.contentAttributes.of({
          ...(ariaLabel ? { "aria-label": ariaLabel } : {}),
          "aria-multiline": "true"
        }),
        EditorView.domEventHandlers({
          paste(event) {
            const files = imageFilesOf(event.clipboardData?.files);
            if (files.length === 0 || !onImageFilesRef.current) {
              return false;
            }
            event.preventDefault();
            onImageFilesRef.current(files);
            return true;
          },
          dragover(event) {
            if (
              onImageFilesRef.current &&
              Array.from(event.dataTransfer?.items ?? []).some((item) =>
                item.type.startsWith("image/")
              )
            ) {
              event.preventDefault();
              return true;
            }
            return false;
          },
          drop(event) {
            const files = imageFilesOf(event.dataTransfer?.files);
            if (files.length === 0 || !onImageFilesRef.current) {
              return false;
            }
            event.preventDefault();
            onImageFilesRef.current(files);
            return true;
          }
        }),
        history(),
        relayHighContrastDarkTheme,
        syntaxHighlighting(relayDarkPlusHighlightStyle),
        keymap.of([
          ...defaultKeymap,
          ...historyKeymap,
          // Tab indents inside the editor instead of moving focus out. Ctrl-m (Alt-Shift-m on
          // macOS, from defaultKeymap) toggles tab-focus mode for keyboard users who need to leave.
          indentWithTab,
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
    if (editorRef) {
      editorRef.current = view;
    }

    return () => {
      view.destroy();
      viewRef.current = null;
      if (editorRef) {
        editorRef.current = null;
      }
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
      prevEditableRef.current = editable;
      return;
    }
    const wasEditable = prevEditableRef.current;
    prevEditableRef.current = editable;
    view.dispatch({
      effects: compartmentsRef.current.editable.reconfigure([
        EditorState.readOnly.of(!editable),
        EditorView.editable.of(editable)
      ])
    });
    if (!wasEditable && editable) {
      view.focus();
    }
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
      data-language={language}
      className={`h-full min-h-0 w-full overflow-hidden rounded-lg border border-zinc-800/90 ${className}`}
    />
  );
}
