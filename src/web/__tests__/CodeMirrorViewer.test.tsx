// @vitest-environment jsdom
import { EditorView } from "@codemirror/view";
import { fireEvent, render, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { CodeMirrorViewer } from "../CodeMirrorViewer.js";

describe("CodeMirrorViewer editing", () => {
  it("indents on Tab instead of leaving the editor, and labels the editing surface", async () => {
    const onChange = vi.fn();
    const editorRef: { current: EditorView | null } = { current: null };
    const { container } = render(
      <CodeMirrorViewer
        value="item"
        language="markdown"
        editable
        ariaLabel="Markdown editor"
        editorRef={editorRef}
        onChange={onChange}
      />
    );
    const content = container.querySelector<HTMLElement>(".cm-content");
    expect(content?.getAttribute("aria-label")).toBe("Markdown editor");

    editorRef.current?.dispatch({ selection: { anchor: 0 } });
    fireEvent.keyDown(content as HTMLElement, { key: "Tab", code: "Tab", keyCode: 9 });

    await waitFor(() => expect(onChange).toHaveBeenCalled());
    expect(onChange.mock.calls.at(-1)?.[0]).toMatch(/^\s+item$/);
  });
});
