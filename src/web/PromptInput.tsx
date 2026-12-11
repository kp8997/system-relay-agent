import {
  type ClipboardEvent,
  type KeyboardEvent,
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef
} from "react";
import { clipboardMimeToExtension, extractPastedImageFiles, isSupportedImageFile } from "./imageMeta.js";

export interface PromptInputHandle {
  focus: (options?: FocusOptions) => void;
  blur: () => void;
  getValue: () => string;
  getSelection: () => { start: number; end: number };
  setSelectionRange: (start: number, end: number) => void;
  isFocused: () => boolean;
}

export interface PromptInputProps {
  id?: string;
  ariaLabel?: string;
  ariaActiveDescendant?: string;
  value: string;
  placeholder: string;
  compact?: boolean;
  paddingRightClass?: string;
  onChange: (value: string, caret: number) => void;
  onSelectCaret?: (caret: number) => void;
  onFocus?: () => void;
  onKeyDown?: (event: KeyboardEvent<HTMLDivElement>) => void;
  onPasteImages?: (files: readonly File[]) => void;
}

const BLOCK_TAGS = new Set(["DIV", "P", "LI", "PRE", "BLOCKQUOTE", "H1", "H2", "H3", "H4", "H5", "H6"]);

interface TextChunk {
  node: Node | null;
  startOffset: number;
  length: number;
  boundaryParent: Node;
  boundaryIndex: number;
  isText: boolean;
}

function normalizeEditableString(raw: string): string {
  return raw.replace(/\r\n?/g, "\n").replace(/\u00a0/g, " ");
}

function isBlockElement(node: Node): node is HTMLElement {
  return node.nodeType === Node.ELEMENT_NODE && BLOCK_TAGS.has((node as HTMLElement).tagName);
}

/**
 * Walks an editable element in serialization order, producing both the plain-text string
 * and a flat-offset mapping table so `getEditableSelection` and `setEditableSelection` match
 * `readEditableText` identically.
 */
function walkEditable(root: HTMLElement): { text: string; chunks: TextChunk[] } {
  const parts: string[] = [];
  const chunks: TextChunk[] = [];
  let offset = 0;

  const pushSynthetic = (str: string, boundaryParent: Node, boundaryIndex: number) => {
    if (!str) {
      return;
    }
    parts.push(str);
    chunks.push({
      node: null,
      startOffset: offset,
      length: str.length,
      boundaryParent,
      boundaryIndex,
      isText: false
    });
    offset += str.length;
  };

  const visitContainer = (container: HTMLElement) => {
    const children = Array.from(container.childNodes);
    for (let i = 0; i < children.length; i += 1) {
      const child = children[i]!;
      const isLast = i === children.length - 1;

      if (child.nodeType === Node.TEXT_NODE) {
        const text = normalizeEditableString(child.textContent ?? "");
        if (text.length > 0) {
          parts.push(text);
          chunks.push({
            node: child,
            startOffset: offset,
            length: text.length,
            boundaryParent: container,
            boundaryIndex: i,
            isText: true
          });
          offset += text.length;
        }
        continue;
      }

      if (child.nodeType !== Node.ELEMENT_NODE) {
        continue;
      }

      const el = child as HTMLElement;
      if (el.tagName === "BR") {
        // A trailing <br> in an empty root or at the end of a container is a browser sentinel.
        if (!isLast) {
          pushSynthetic("\n", container, i);
        }
        continue;
      }

      if (isBlockElement(el)) {
        const prevWritten = parts.join("");
        if (offset > 0 && !prevWritten.endsWith("\n")) {
          pushSynthetic("\n", container, i);
        }
        visitContainer(el);
        if (!isLast) {
          pushSynthetic("\n", container, i + 1);
        }
        continue;
      }

      visitContainer(el);
    }
  };

  visitContainer(root);
  return { text: parts.join(""), chunks };
}

/** Reads plain text from a `contenteditable` element, normalizing `<br>`, blocks, and NBSPs. */
export function readEditableText(root: HTMLElement): string {
  return walkEditable(root).text;
}

function resolveDomPointToOffset(
  root: HTMLElement,
  targetNode: Node,
  targetOffset: number,
  walked: { text: string; chunks: TextChunk[] }
): number {
  if (targetNode.nodeType === Node.TEXT_NODE) {
    const match = walked.chunks.find((c) => c.isText && c.node === targetNode);
    if (match) {
      return match.startOffset + Math.min(targetOffset, match.length);
    }
  }

  // Element boundary: map (targetNode, targetOffset) to the first node at or after it in document order.
  const childNodes = targetNode.childNodes;
  const refNode = targetOffset < childNodes.length ? childNodes[targetOffset]! : null;
  for (const chunk of walked.chunks) {
    if (chunk.isText && chunk.node) {
      if (refNode) {
        if (
          chunk.node === refNode ||
          refNode.contains(chunk.node) ||
          (refNode.compareDocumentPosition(chunk.node) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0
        ) {
          return chunk.startOffset;
        }
      } else if (
        targetNode === chunk.node.parentNode ||
        targetNode.contains(chunk.node)
      ) {
        continue;
      } else if (
        (targetNode.compareDocumentPosition(chunk.node) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0
      ) {
        return chunk.startOffset;
      }
    } else if (!chunk.isText) {
      if (chunk.boundaryParent === targetNode && chunk.boundaryIndex >= targetOffset) {
        return chunk.startOffset;
      }
    }
  }
  void root;
  return walked.text.length;
}

/** Returns the current `{ start, end }` plain-text selection offsets inside `root`. */
export function getEditableSelection(root: HTMLElement): { start: number; end: number } {
  const walked = walkEditable(root);
  const sel = typeof window !== "undefined" ? window.getSelection() : null;
  if (!sel || sel.rangeCount === 0) {
    return { start: walked.text.length, end: walked.text.length };
  }
  const range = sel.getRangeAt(0);
  if (!root.contains(range.startContainer) || !root.contains(range.endContainer)) {
    return { start: walked.text.length, end: walked.text.length };
  }
  const start = resolveDomPointToOffset(root, range.startContainer, range.startOffset, walked);
  const end = range.collapsed
    ? start
    : resolveDomPointToOffset(root, range.endContainer, range.endOffset, walked);
  return start <= end ? { start, end } : { start: end, end: start };
}

function offsetToDomPoint(
  root: HTMLElement,
  offset: number,
  walked: { text: string; chunks: TextChunk[] }
): { node: Node; offset: number } {
  const clamped = Math.max(0, Math.min(offset, walked.text.length));
  for (const chunk of walked.chunks) {
    const chunkEnd = chunk.startOffset + chunk.length;
    if (clamped <= chunkEnd) {
      if (chunk.isText && chunk.node) {
        return { node: chunk.node, offset: clamped - chunk.startOffset };
      }
      const idx =
        clamped <= chunk.startOffset
          ? chunk.boundaryIndex
          : Math.min(chunk.boundaryParent.childNodes.length, chunk.boundaryIndex + 1);
      return { node: chunk.boundaryParent, offset: idx };
    }
  }
  const lastText = [...walked.chunks].reverse().find((c) => c.isText && c.node);
  if (lastText?.node) {
    return { node: lastText.node, offset: lastText.length };
  }
  return { node: root, offset: root.childNodes.length };
}

/** Sets the DOM selection inside `root` to plain-text offsets `[start, end]`. */
export function setEditableSelection(root: HTMLElement, start: number, end: number): void {
  const sel = typeof window !== "undefined" ? window.getSelection() : null;
  if (!sel) {
    return;
  }
  const walked = walkEditable(root);
  const s = offsetToDomPoint(root, start, walked);
  const e = offsetToDomPoint(root, end, walked);
  const range = document.createRange();
  range.setStart(s.node, s.offset);
  range.setEnd(e.node, e.offset);
  sel.removeAllRanges();
  sel.addRange(range);
}

/** Decodes a `data:image/...;base64,...` URI into a validated `File`, or `null` if invalid/unsupported. */
export function dataUrlToImageFile(dataUrl: string, index = 1): File | null {
  const match = /^data:(image\/[a-z0-9.+-]+);base64,([a-z0-9+/=\s]+)$/i.exec(dataUrl.trim());
  if (!match) {
    return null;
  }
  const mimeType = match[1]!.toLowerCase();
  if (!isSupportedImageFile({ type: mimeType, name: "" })) {
    return null;
  }
  try {
    const raw = atob(match[2]!.replace(/\s+/g, ""));
    const bytes = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i += 1) {
      bytes[i] = raw.charCodeAt(i);
    }
    const ext = clipboardMimeToExtension(mimeType);
    return new File([bytes], `pasted-image-${index}.${ext}`, { type: mimeType });
  } catch {
    return null;
  }
}

async function rescueImageSources(
  srcs: readonly string[],
  onFiles: (files: readonly File[]) => void
): Promise<void> {
  const rescued: File[] = [];
  for (let i = 0; i < srcs.length; i += 1) {
    const src = srcs[i]!;
    if (src.startsWith("data:image/")) {
      const file = dataUrlToImageFile(src, rescued.length + 1);
      if (file) {
        rescued.push(file);
      }
      continue;
    }
    if (src.startsWith("blob:")) {
      try {
        const res = await fetch(src);
        const blob = await res.blob();
        if (isSupportedImageFile({ type: blob.type, name: "" })) {
          const ext = clipboardMimeToExtension(blob.type);
          rescued.push(
            new File([blob], `pasted-image-${rescued.length + 1}.${ext}`, {
              type: blob.type || "image/png"
            })
          );
        }
      } catch {
        // Ignore unfetchable transient blob URLs.
      }
    }
  }
  if (rescued.length > 0) {
    onFiles(rescued);
  }
}

function extractHtmlImageSrcs(html: string): string[] {
  if (!html.includes("<img")) {
    return [];
  }
  const doc = new DOMParser().parseFromString(html, "text/html");
  return Array.from(doc.querySelectorAll("img"))
    .map((img) => img.getAttribute("src") ?? "")
    .filter((src) => src.startsWith("data:image/") || src.startsWith("blob:"));
}

/**
 * Plain-text `contenteditable="true"` composer input.
 * Using `contenteditable="true"` instead of `<textarea>` lets iOS/iPadOS 27 expose native
 * screenshot/clipboard image paste in the keyboard bar, while three defense-in-depth layers
 * (`paste`, `beforeinput`, and `input` cleanup) keep the field strictly plain text.
 */
export const PromptInput = forwardRef<PromptInputHandle, PromptInputProps>(function PromptInput(
  {
    id,
    ariaLabel = "Prompt",
    ariaActiveDescendant,
    value,
    placeholder,
    compact = false,
    paddingRightClass = "pr-10",
    onChange,
    onSelectCaret,
    onFocus,
    onKeyDown,
    onPasteImages
  },
  ref
) {
  const editorRef = useRef<HTMLDivElement | null>(null);
  const lastEmittedRef = useRef<string>(value);
  const isComposingRef = useRef<boolean>(false);
  const handledPasteAtRef = useRef<number>(0);

  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const onSelectCaretRef = useRef(onSelectCaret);
  onSelectCaretRef.current = onSelectCaret;
  const onPasteImagesRef = useRef(onPasteImages);
  onPasteImagesRef.current = onPasteImages;

  const insertPlainTextAtSelection = useCallback((rawText: string) => {
    const el = editorRef.current;
    if (!el) {
      return;
    }
    const clean = normalizeEditableString(rawText);
    const currentText = readEditableText(el);
    const sel = getEditableSelection(el);
    const nextText = currentText.slice(0, sel.start) + clean + currentText.slice(sel.end);
    const nextCaret = sel.start + clean.length;
    el.textContent = nextText;
    setEditableSelection(el, nextCaret, nextCaret);
    lastEmittedRef.current = nextText;
    onChangeRef.current(nextText, nextCaret);
  }, []);

  useImperativeHandle(
    ref,
    () => ({
      focus: (options?: FocusOptions) => {
        editorRef.current?.focus(options);
      },
      blur: () => {
        editorRef.current?.blur();
      },
      getValue: () => {
        const el = editorRef.current;
        return el ? readEditableText(el) : lastEmittedRef.current;
      },
      getSelection: () => {
        const el = editorRef.current;
        if (!el) {
          return { start: 0, end: 0 };
        }
        return getEditableSelection(el);
      },
      setSelectionRange: (start: number, end: number) => {
        const el = editorRef.current;
        if (el) {
          setEditableSelection(el, start, end);
        }
      },
      isFocused: () => {
        const el = editorRef.current;
        return Boolean(el && document.activeElement === el);
      }
    }),
    []
  );

  // Sync external `value` updates (Clear on send, Revert, Slash completion, Dictation) without
  // clobbering active DOM selection during typing or IME composition.
  useLayoutEffect(() => {
    const el = editorRef.current;
    if (!el || isComposingRef.current) {
      return;
    }
    if (readEditableText(el) !== value) {
      el.textContent = value;
      lastEmittedRef.current = value;
    }
  }, [value]);

  // Layer 2: native `beforeinput` blocks rich formatting (`format*`) and captures deferred pastes.
  useEffect(() => {
    const el = editorRef.current;
    if (!el) {
      return;
    }
    const onBeforeInput = (event: InputEvent) => {
      if (event.inputType?.startsWith("format")) {
        event.preventDefault();
        return;
      }
      if (event.inputType === "insertFromPaste" || event.inputType === "insertFromDrop") {
        const dt = event.dataTransfer;
        if (!dt) {
          return;
        }
        const files = extractPastedImageFiles(dt);
        if (files.length > 0) {
          event.preventDefault();
          if (Date.now() - handledPasteAtRef.current < 100) {
            return;
          }
          handledPasteAtRef.current = Date.now();
          onPasteImagesRef.current?.(files);
          return;
        }
        const plain = dt.getData("text/plain");
        if (plain) {
          event.preventDefault();
          if (Date.now() - handledPasteAtRef.current < 100) {
            return;
          }
          handledPasteAtRef.current = Date.now();
          insertPlainTextAtSelection(plain);
        }
      }
    };
    el.addEventListener("beforeinput", onBeforeInput);
    return () => {
      el.removeEventListener("beforeinput", onBeforeInput);
    };
  }, [insertPlainTextAtSelection]);

  // Notify caret position changes on selection updates while focused.
  useEffect(() => {
    const handleSelectionChange = () => {
      const el = editorRef.current;
      if (!el || document.activeElement !== el) {
        return;
      }
      onSelectCaretRef.current?.(getEditableSelection(el).start);
    };
    document.addEventListener("selectionchange", handleSelectionChange);
    return () => {
      document.removeEventListener("selectionchange", handleSelectionChange);
    };
  }, []);

  // Layer 1: synchronous `paste` handler for clipboard image files, data/blob images, or plain text.
  const handlePaste = (event: ClipboardEvent<HTMLDivElement>) => {
    const dt = event.clipboardData;
    const pastedFiles = extractPastedImageFiles(dt);
    if (pastedFiles.length > 0) {
      event.preventDefault();
      handledPasteAtRef.current = Date.now();
      onPasteImagesRef.current?.(pastedFiles);
      return;
    }

    const html = dt?.getData("text/html") ?? "";
    const plain = dt?.getData("text/plain") ?? "";
    if (html && !plain.trim()) {
      const htmlSrcs = extractHtmlImageSrcs(html);
      if (htmlSrcs.length > 0) {
        event.preventDefault();
        handledPasteAtRef.current = Date.now();
        void rescueImageSources(htmlSrcs, (files) => onPasteImagesRef.current?.(files));
        return;
      }
    }

    const hasAnyType = Boolean(
      dt &&
        ((dt.types && dt.types.length > 0) ||
          (dt.items && dt.items.length > 0) ||
          (dt.files && dt.files.length > 0))
    );
    // If clipboardData is completely empty (e.g. deferred iOS 27 pasteboard), let WebKit invoke
    // `beforeinput` or insert `<img>` into DOM so Layer 2/3 can rescue it.
    if (!plain && !html && !hasAnyType) {
      return;
    }

    if (plain) {
      event.preventDefault();
      handledPasteAtRef.current = Date.now();
      insertPlainTextAtSelection(plain);
      return;
    }

    if (html) {
      event.preventDefault();
      handledPasteAtRef.current = Date.now();
      const doc = new DOMParser().parseFromString(html, "text/html");
      const stripped = doc.body.textContent ?? "";
      if (stripped) {
        insertPlainTextAtSelection(stripped);
      }
    }
  };

  // Layer 3: strip and rescue any `<img>` elements inserted natively by WebKit, and strip stray markup.
  const handleInput = () => {
    const el = editorRef.current;
    if (!el) {
      return;
    }

    const imgs = Array.from(el.querySelectorAll("img"));
    if (imgs.length > 0) {
      const srcs = imgs.map((img) => img.getAttribute("src") ?? "").filter(Boolean);
      for (const img of imgs) {
        img.remove();
      }
      if (srcs.length > 0) {
        void rescueImageSources(srcs, (files) => onPasteImagesRef.current?.(files));
      }
    }

    const nextText = readEditableText(el);
    if (!isComposingRef.current) {
      const hasRichElements = Array.from(el.querySelectorAll("*")).some(
        (child) => child.tagName !== "BR" && child.tagName !== "DIV" && child.tagName !== "P"
      );
      if (hasRichElements) {
        const sel = getEditableSelection(el);
        el.textContent = nextText;
        setEditableSelection(el, sel.start, sel.end);
      }
    }

    const caret = getEditableSelection(el).start;
    lastEmittedRef.current = nextText;
    onChangeRef.current(nextText, caret);
  };

  const reportCaret = () => {
    const el = editorRef.current;
    if (el) {
      onSelectCaretRef.current?.(getEditableSelection(el).start);
    }
  };

  return (
    <div className="relative w-full">
      {value.length === 0 && (
        <span
          aria-hidden="true"
          className={`pointer-events-none absolute inset-x-0 top-0 truncate text-base leading-relaxed text-zinc-400 select-none sm:text-sm ${paddingRightClass}`}
        >
          {placeholder}
        </span>
      )}
      <div
        ref={editorRef}
        id={id}
        role="textbox"
        aria-multiline="true"
        aria-label={ariaLabel}
        aria-activedescendant={ariaActiveDescendant}
        tabIndex={0}
        contentEditable="true"
        suppressContentEditableWarning
        spellCheck
        autoCorrect="on"
        autoCapitalize="sentences"
        data-rows={compact ? "1" : "2"}
        onFocus={onFocus}
        onKeyDown={onKeyDown}
        onKeyUp={reportCaret}
        onMouseUp={reportCaret}
        onTouchEnd={reportCaret}
        onPaste={handlePaste}
        onInput={handleInput}
        onCompositionStart={() => {
          isComposingRef.current = true;
        }}
        onCompositionEnd={() => {
          isComposingRef.current = false;
          handleInput();
        }}
        className={`w-full whitespace-pre-wrap break-words bg-transparent text-base leading-relaxed text-zinc-100 outline-none focus:outline-none focus-visible:outline-none sm:text-sm ${
          compact ? "min-h-[1.625rem] max-h-40 overflow-y-auto" : "min-h-[3.25rem] max-h-48 overflow-y-auto"
        } ${paddingRightClass}`}
      />
    </div>
  );
});
