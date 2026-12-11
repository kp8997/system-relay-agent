// @vitest-environment jsdom

import { cleanup, createEvent, fireEvent, render, screen } from "@testing-library/react";
import { createRef } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  getEditableSelection,
  PromptInput,
  type PromptInputHandle,
  readEditableText,
  setEditableSelection
} from "../PromptInput.js";

const TINY_PNG_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

describe("PromptInput", () => {
  afterEach(() => {
    cleanup();
    window.getSelection()?.removeAllRanges();
    vi.restoreAllMocks();
  });

  it("readEditableText normalizes NBSPs, sentinel <br>, <br> lines, and block divs", () => {
    const el = document.createElement("div");

    el.innerHTML = "";
    expect(readEditableText(el)).toBe("");

    el.innerHTML = "<br>";
    expect(readEditableText(el)).toBe("");

    el.innerHTML = "<div><br></div>";
    expect(readEditableText(el)).toBe("");

    el.innerHTML = "hello\u00a0world";
    expect(readEditableText(el)).toBe("hello world");

    el.innerHTML = "line 1<br>line 2";
    expect(readEditableText(el)).toBe("line 1\nline 2");

    el.innerHTML = "<div>line 1</div><div><br></div><div>line 3</div>";
    expect(readEditableText(el)).toBe("line 1\n\nline 3");

    el.innerHTML = "first<div>second</div>";
    expect(readEditableText(el)).toBe("first\nsecond");
  });

  it("getEditableSelection and setEditableSelection map flat offsets across single and multi-line content", () => {
    const el = document.createElement("div");
    el.setAttribute("contenteditable", "true");
    document.body.appendChild(el);
    try {
      el.textContent = "hello world";
      setEditableSelection(el, 2, 5);
      expect(getEditableSelection(el)).toEqual({ start: 2, end: 5 });

      el.innerHTML = "<div>alpha</div><div>beta</div>";
      expect(readEditableText(el)).toBe("alpha\nbeta");
      setEditableSelection(el, 7, 10);
      expect(getEditableSelection(el)).toEqual({ start: 7, end: 10 });
    } finally {
      el.remove();
    }
  });

  it("Layer 1 (paste): handles clipboard images, strips rich HTML to plain text, and leaves empty clipboardData uncancelled", () => {
    const onChange = vi.fn();
    const onPasteImages = vi.fn();
    const ref = createRef<PromptInputHandle>();

    render(
      <PromptInput
        ref={ref}
        value=""
        placeholder="Ask…"
        onChange={onChange}
        onPasteImages={onPasteImages}
      />
    );

    const textbox = screen.getByRole("textbox", { name: "Prompt" });
    ref.current?.focus();

    // 1. Image paste
    const png = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], "", { type: "image/png" });
    const imgPaste = createEvent.paste(textbox, {
      clipboardData: {
        types: ["Files"],
        items: [{ kind: "file", getAsFile: () => png }],
        files: [png],
        getData: () => ""
      }
    });
    fireEvent(textbox, imgPaste);
    expect(imgPaste.defaultPrevented).toBe(true);
    expect(onPasteImages).toHaveBeenCalledTimes(1);
    expect(onPasteImages.mock.calls[0]?.[0][0]?.name).toBe("pasted-image-1.png");

    // 2. Rich HTML paste strips styling and inserts plain text at caret
    const htmlPaste = createEvent.paste(textbox, {
      clipboardData: {
        types: ["text/html", "text/plain"],
        items: [],
        files: [],
        getData: (type: string) =>
          type === "text/html" ? '<b style="color:red">styled text</b>' : "styled text"
      }
    });
    fireEvent(textbox, htmlPaste);
    expect(htmlPaste.defaultPrevented).toBe(true);
    expect(textbox.textContent).toBe("styled text");
    expect(textbox.querySelector("b")).toBeNull();
    expect(onChange).toHaveBeenLastCalledWith("styled text", 11);

    // 3. Completely empty clipboardData (deferred iOS pasteboard) must NOT call preventDefault
    const emptyPaste = createEvent.paste(textbox, {
      clipboardData: {
        types: [],
        items: [],
        files: [],
        getData: () => ""
      }
    });
    fireEvent(textbox, emptyPaste);
    expect(emptyPaste.defaultPrevented).toBe(false);
  });

  it("Layer 2 (beforeinput): uploads image from insertFromPaste, blocks formatBold, and deduplicates against Layer 1", () => {
    const onChange = vi.fn();
    const onPasteImages = vi.fn();
    render(
      <PromptInput
        value=""
        placeholder="Ask…"
        onChange={onChange}
        onPasteImages={onPasteImages}
      />
    );

    const textbox = screen.getByRole("textbox", { name: "Prompt" });
    const png = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], "shot.png", {
      type: "image/png"
    });

    // format* inputType is blocked
    const formatEvent = new Event("beforeinput", { bubbles: true, cancelable: true }) as Event & {
      inputType: string;
    };
    formatEvent.inputType = "formatBold";
    textbox.dispatchEvent(formatEvent);
    expect(formatEvent.defaultPrevented).toBe(true);

    // Deferred beforeinput with dataTransfer image uploads once
    const pasteInputEvent = new Event("beforeinput", { bubbles: true, cancelable: true }) as Event & {
      inputType: string;
      dataTransfer: unknown;
    };
    pasteInputEvent.inputType = "insertFromPaste";
    pasteInputEvent.dataTransfer = {
      items: [{ kind: "file", getAsFile: () => png }],
      files: [png],
      getData: () => ""
    };
    textbox.dispatchEvent(pasteInputEvent);
    expect(pasteInputEvent.defaultPrevented).toBe(true);
    expect(onPasteImages).toHaveBeenCalledTimes(1);

    // Subsequent duplicate paste/beforeinput within 100ms does not double-upload
    const dupEvent = new Event("beforeinput", { bubbles: true, cancelable: true }) as Event & {
      inputType: string;
      dataTransfer: unknown;
    };
    dupEvent.inputType = "insertFromPaste";
    dupEvent.dataTransfer = pasteInputEvent.dataTransfer;
    textbox.dispatchEvent(dupEvent);
    expect(dupEvent.defaultPrevented).toBe(true);
    expect(onPasteImages).toHaveBeenCalledTimes(1);
  });

  it("Layer 3 (onInput DOM rescue): strips injected <img> data URLs and forwards rescued Files", () => {
    const onChange = vi.fn();
    const onPasteImages = vi.fn();
    render(
      <PromptInput
        value="hello "
        placeholder="Ask…"
        onChange={onChange}
        onPasteImages={onPasteImages}
      />
    );

    const textbox = screen.getByRole("textbox", { name: "Prompt" });
    const img = document.createElement("img");
    img.src = TINY_PNG_DATA_URL;
    textbox.appendChild(img);

    fireEvent.input(textbox);

    expect(textbox.querySelector("img")).toBeNull();
    expect(onPasteImages).toHaveBeenCalledTimes(1);
    const rescued = onPasteImages.mock.calls[0]?.[0] as File[];
    expect(rescued).toHaveLength(1);
    expect(rescued[0]?.type).toBe("image/png");
    expect(rescued[0]?.name).toBe("pasted-image-1.png");
    expect(rescued[0]!.size).toBeGreaterThan(0);
    expect(onChange).toHaveBeenLastCalledWith("hello ", 6);
  });
});
