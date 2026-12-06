import type { CodeMirrorViewerProps } from "../CodeMirrorViewer.js";

/**
 * jsdom can't type into CodeMirror's contenteditable, so view tests swap the editor for a
 * textarea with the same props. Tab handling is covered by CodeMirrorViewer.test.tsx.
 * Use: vi.mock("../CodeMirrorViewer.js", () => import("./codeMirrorTextareaMock.js"))
 */
export function CodeMirrorViewer({ value, onChange, ariaLabel, placeholder }: CodeMirrorViewerProps) {
  return (
    <textarea
      aria-label={ariaLabel}
      placeholder={placeholder}
      value={value}
      onChange={(event) => onChange?.(event.target.value)}
    />
  );
}
