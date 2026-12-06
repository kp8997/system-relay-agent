import { createContext, isValidElement, lazy, type ReactNode, Suspense, useContext, useMemo, useState } from "react";
import ReactMarkdown, { defaultUrlTransform, type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { useImageGallery, type GalleryImage } from "./sessionImageGallery.js";
import { parseRelayQuestionJson, RELAY_QUESTION_LANGUAGE } from "./questionDetection.js";
import {
  type ExplorerFileTarget,
  parseInlineFileToken,
  parseWorkspaceFileHref
} from "./workspaceLinks.js";

const LazyMermaidBlock = lazy(async () => {
  const mod = await import("./MermaidBlock");
  return { default: mod.MermaidBlock };
});

const LazyMathMarkdown = lazy(async () => {
  const mod = await import("./MathMarkdown");
  return { default: mod.MathMarkdown };
});

const LazyMediaLightbox = lazy(async () => {
  const mod = await import("./MediaLightbox.js");
  return { default: mod.MediaLightbox };
});

const LazyVerificationMediaLightbox = lazy(async () => {
  const mod = await import("./VerificationMediaLightbox.js");
  return { default: mod.VerificationMediaLightbox };
});

const StreamingMarkdownContext = createContext(false);

interface ExplorerLinkContextValue {
  activeRepoName: string | null;
  onOpenExplorerFile?: (target: ExplorerFileTarget) => void;
}

const ExplorerLinkContext = createContext<ExplorerLinkContextValue>({
  activeRepoName: null
});

/** Returns a click handler when `href` points at a page the host can open itself, else null. */
export type ResolveDocLink = (href: string) => (() => void) | null;

const DocLinkContext = createContext<ResolveDocLink | null>(null);

interface LightboxImageTarget {
  src: string;
  alt: string;
}

interface LightboxVideoTarget {
  src: string;
  filename: string;
}

const ImageLightboxContext = createContext<((target: LightboxImageTarget, trigger: Element) => void) | null>(null);
const VideoLightboxContext = createContext<((target: LightboxVideoTarget) => void) | null>(null);

function downloadImage(src: string, filename: string) {
  const link = document.createElement("a");
  link.href = src;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
}

function extractTextContent(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") {
    return String(node);
  }
  if (Array.isArray(node)) {
    return node.map(extractTextContent).join("");
  }
  if (isValidElement<{ children?: ReactNode }>(node)) {
    return extractTextContent(node.props.children);
  }
  return "";
}

function sanitizeHref(rawHref?: string): string | null {
  if (!rawHref) {
    return null;
  }
  const trimmed = rawHref.trim();
  if (!trimmed) {
    return null;
  }
  if (trimmed.startsWith("#")) {
    return trimmed;
  }
  if (/^\/api\/verification\/media\/[A-Za-z0-9_-]+$/.test(trimmed)) {
    return trimmed;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "http:" || parsed.protocol === "https:" || parsed.protocol === "mailto:") {
      return trimmed;
    }
  } catch {
    return null;
  }
  return null;
}

function CodeBlock({ language, code }: { language: string; code: string }) {
  const [copied, setCopied] = useState(false);

  const handleCopy = () => {
    const clean = code.replace(/\n$/, "");
    void navigator.clipboard?.writeText(clean).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    });
  };

  return (
    <div className="my-3 overflow-hidden rounded-xl border border-zinc-800 bg-zinc-950/90">
      <div className="flex items-center justify-between border-b border-zinc-800/80 bg-zinc-900/70 px-3 py-1.5 text-[11px] text-zinc-400">
        <span className="font-mono lowercase">{language}</span>
        <button
          type="button"
          onClick={handleCopy}
          aria-label={`Copy ${language} code`}
          className="min-h-8 rounded-md px-2.5 py-0.5 text-[11px] font-medium text-zinc-300 transition hover:bg-zinc-800 hover:text-zinc-100 focus-visible:ring-2 focus-visible:ring-sky-400"
        >
          {copied ? "Copied" : "Copy"}
        </button>
        <span role="status" aria-live="polite" className="sr-only">
          {copied ? `Copied ${language} code to clipboard` : ""}
        </span>
      </div>
      <pre className="overflow-x-auto p-3 font-mono text-xs leading-relaxed text-zinc-200">
        <code>{code.replace(/\n$/, "")}</code>
      </pre>
    </div>
  );
}

function MarkdownImageRenderer({ src, alt }: { src?: string; alt?: string }) {
  const onOpenImage = useContext(ImageLightboxContext);
  if (typeof src !== "string" || !src.trim()) {
    return null;
  }
  const cleanAlt = alt ?? "";
  return (
    <button
      type="button"
      aria-label={cleanAlt ? `Inspect image ${cleanAlt}` : "Inspect image"}
      data-gallery-src={src}
      data-gallery-alt={cleanAlt}
      onClick={(event) => onOpenImage?.({ src, alt: cleanAlt }, event.currentTarget)}
      className="group my-2 block max-w-full cursor-zoom-in overflow-hidden rounded-lg border border-zinc-800 bg-zinc-950 p-0 text-left transition hover:border-sky-400/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400"
    >
      <img
        src={src}
        alt={cleanAlt}
        loading="lazy"
        className="block max-h-96 max-w-full object-contain transition duration-150 group-hover:scale-[1.01]"
      />
    </button>
  );
}

const markdownComponents: Components = {
  // Verification reports embed screenshots served by the relay; open them in-app in MediaLightbox.
  img: ({ src, alt }) => <MarkdownImageRenderer src={typeof src === "string" ? src : undefined} alt={alt} />,
  h1: ({ children }) => (
    <h2 className="mt-4 mb-2 text-lg font-semibold tracking-tight text-zinc-50 first:mt-0">
      {children}
    </h2>
  ),
  h2: ({ children }) => (
    <h2 className="mt-4 mb-2 text-base font-semibold tracking-tight text-zinc-100 first:mt-0">
      {children}
    </h2>
  ),
  h3: ({ children }) => (
    <h3 className="mt-3.5 mb-1.5 text-sm font-semibold text-zinc-100 first:mt-0">{children}</h3>
  ),
  h4: ({ children }) => (
    <h4 className="mt-3 mb-1 text-sm font-medium text-zinc-200 first:mt-0">{children}</h4>
  ),
  p: ({ children }) => (
    <p className="my-2 text-sm leading-relaxed text-zinc-200 first:mt-0 last:mb-0">{children}</p>
  ),
  ul: ({ children }) => (
    <ul className="my-2 list-disc space-y-1 pl-5 text-sm leading-relaxed text-zinc-200">
      {children}
    </ul>
  ),
  ol: ({ children }) => (
    <ol className="my-2 list-decimal space-y-1 pl-5 text-sm leading-relaxed text-zinc-200">
      {children}
    </ol>
  ),
  li: ({ children }) => <li className="leading-relaxed">{children}</li>,
  blockquote: ({ children }) => (
    <blockquote className="my-2.5 border-l-2 border-zinc-700 pl-3 text-sm italic text-zinc-300">
      {children}
    </blockquote>
  ),
  hr: () => <hr className="my-4 border-zinc-800" />,
  strong: ({ children }) => <strong className="font-semibold text-zinc-50">{children}</strong>,
  em: ({ children }) => <em className="italic text-zinc-200">{children}</em>,
  a: ({ href, children }) => {
    return <AnchorRenderer href={href}>{children}</AnchorRenderer>;
  },
  pre: ({ children }) => {
    return <PreCodeBlock>{children}</PreCodeBlock>;
  },
  code: ({ className, children }) => {
    return <InlineCodeRenderer className={className}>{children}</InlineCodeRenderer>;
  },
  table: ({ children }) => (
    <div className="my-3 overflow-x-auto rounded-xl border border-zinc-800 bg-zinc-900/50">
      <table className="w-full border-collapse text-left text-xs">{children}</table>
    </div>
  ),
  thead: ({ children }) => (
    <thead className="border-b border-zinc-800 bg-zinc-900/90 text-zinc-300">{children}</thead>
  ),
  tbody: ({ children }) => <tbody className="divide-y divide-zinc-800/70">{children}</tbody>,
  tr: ({ children }) => <tr className="transition hover:bg-zinc-800/30">{children}</tr>,
  th: ({ children }) => (
    <th className="whitespace-nowrap px-3 py-2 font-semibold text-zinc-200">{children}</th>
  ),
  td: ({ children }) => <td className="px-3 py-2 align-top text-zinc-300">{children}</td>
};

function AnchorRenderer({ href, children }: { href?: string; children: ReactNode }) {
  const { activeRepoName, onOpenExplorerFile } = useContext(ExplorerLinkContext);
  const onOpenVideo = useContext(VideoLightboxContext);
  const resolveDocLink = useContext(DocLinkContext);
  const openDoc = href && resolveDocLink ? resolveDocLink(href) : null;
  if (openDoc) {
    return (
      <button
        type="button"
        onClick={openDoc}
        className="cursor-pointer text-left text-sky-400 underline decoration-sky-400/50 underline-offset-2 transition hover:text-sky-300"
      >
        {children}
      </button>
    );
  }
  if (href && onOpenExplorerFile) {
    const target = parseWorkspaceFileHref(href, activeRepoName);
    if (target) {
      return (
        <button
          type="button"
          onClick={() => onOpenExplorerFile(target)}
          className="cursor-pointer text-left text-sky-400 underline decoration-sky-400/50 underline-offset-2 transition hover:text-sky-300"
        >
          {children}
        </button>
      );
    }
  }

  const safeHref = sanitizeHref(href);
  if (!safeHref) {
    return <span className="text-zinc-300">{children}</span>;
  }
  if (safeHref.startsWith("/api/verification/media/") && onOpenVideo) {
    const rawLabel = extractTextContent(children);
    const filename = rawLabel.replace(/^(?:▶\s*)?Screen recording:\s*/i, "").trim() || "recording.webm";
    return (
      <button
        type="button"
        onClick={() => onOpenVideo({ src: safeHref, filename })}
        className="cursor-pointer text-left text-sky-400 underline decoration-sky-400/50 underline-offset-2 transition hover:text-sky-300"
      >
        {children}
      </button>
    );
  }
  const openInNewTab =
    safeHref.startsWith("http:") ||
    safeHref.startsWith("https:") ||
    safeHref.startsWith("/api/verification/media/");
  return (
    <a
      href={safeHref}
      {...(openInNewTab ? { target: "_blank", rel: "noopener noreferrer" } : {})}
      className="text-sky-400 underline decoration-sky-400/50 underline-offset-2 transition hover:text-sky-300"
    >
      {children}
    </a>
  );
}

function InlineCodeRenderer({ className, children }: { className?: string; children: ReactNode }) {
  const { activeRepoName, onOpenExplorerFile } = useContext(ExplorerLinkContext);
  if (!className && onOpenExplorerFile) {
    const rawText = extractTextContent(children).trim();
    const target = parseInlineFileToken(rawText, activeRepoName);
    if (target) {
      return (
        <button
          type="button"
          onClick={() => onOpenExplorerFile(target)}
          className="inline cursor-pointer rounded-md border border-sky-500/30 bg-zinc-800/90 px-1.5 py-0.5 font-mono text-[12.5px] text-sky-300 transition hover:border-sky-400 hover:bg-zinc-800"
        >
          {children}
        </button>
      );
    }
  }
  return (
    <code className="rounded-md bg-zinc-800/90 px-1.5 py-0.5 font-mono text-[12.5px] text-amber-200/90">
      {children}
    </code>
  );
}

/**
 * Transcript view of a ```relay-question block: the question and its options as plain text.
 * The interactive form itself is docked above the composer (QuestionDock).
 */
function RelayQuestionSummary({ code }: { code: string }) {
  const question = parseRelayQuestionJson(code);
  if (!question) {
    return (
      <p className="my-2 text-xs italic text-zinc-500" aria-live="polite">
        Preparing a question…
      </p>
    );
  }
  return (
    <div
      aria-label="Agent question"
      className="my-2 flex flex-col gap-1.5 rounded-xl border border-zinc-800 bg-zinc-900/50 px-3 py-2.5"
    >
      <p className="text-[13px] font-medium text-zinc-100">{question.question}</p>
      <ol className="flex list-none flex-col gap-1 p-0 text-xs text-zinc-300">
        {question.options.map((option) => (
          <li key={option.id} className="flex gap-2">
            <span className="font-mono text-zinc-500">{option.marker}.</span>
            <span>
              {option.label}
              {option.description && (
                <span className="text-zinc-500"> — {option.description}</span>
              )}
            </span>
          </li>
        ))}
      </ol>
    </div>
  );
}

function PreCodeBlock({ children }: { children: ReactNode }) {
  const isStreaming = useContext(StreamingMarkdownContext);
  const childElement = Array.isArray(children) ? children[0] : children;
  if (isValidElement<{ className?: string; children?: ReactNode }>(childElement)) {
    const match = /language-([\w-]+)/.exec(childElement.props.className ?? "");
    const language = match?.[1] ?? "text";
    const code = extractTextContent(childElement.props.children);
    if (language.toLowerCase() === "mermaid") {
      return (
        <Suspense fallback={<CodeBlock language="mermaid" code={code} />}>
          <LazyMermaidBlock code={code} isStreaming={isStreaming} />
        </Suspense>
      );
    }
    if (language.toLowerCase() === RELAY_QUESTION_LANGUAGE) {
      return <RelayQuestionSummary code={code} />;
    }
    return <CodeBlock language={language} code={code} />;
  }
  return <CodeBlock language="text" code={extractTextContent(children)} />;
}

const SAFE_MATH_TOKEN_RE = /\\[a-zA-Z]+|[_^{}=<>+\-*/]|^[a-z]$/;

function isSafeInlineMath(expr: string): boolean {
  if (!expr || /^\s|\s$/.test(expr) || /^\d/.test(expr)) {
    return false;
  }
  return SAFE_MATH_TOKEN_RE.test(expr);
}

/**
 * Normalizes safe single-dollar inline math (`$\to$`, `$x^2$`) into `$$...$$`
 * outside fenced/inline code spans while leaving literal currency (`$10 to $20`)
 * untouched as plain text.
 */
function prepareMathContent(content: string): { text: string; hasMath: boolean } {
  if (!content.includes("$")) {
    return { text: content, hasMath: false };
  }

  let hasMath = false;
  let output = "";
  let i = 0;

  while (i < content.length) {
    // Skip fenced code blocks starting at line beginning.
    if (i === 0 || content[i - 1] === "\n") {
      const slice = content.slice(i);
      const fenceMatch = /^( {0,3})(`{3,}|~{3,})/.exec(slice);
      const fenceToken = fenceMatch?.[2];
      if (fenceToken) {
        const fenceChar = fenceToken[0];
        const fenceLen = fenceToken.length;
        const headerEnd = content.indexOf("\n", i);
        if (headerEnd === -1) {
          output += slice;
          break;
        }
        const closeRe = new RegExp(`\\n {0,3}${fenceChar}{${fenceLen},}[ \\t]*(?=\\n|$)`);
        const restAfterHeader = content.slice(headerEnd);
        const closeMatch = closeRe.exec(restAfterHeader);
        if (!closeMatch) {
          output += slice;
          break;
        }
        const blockEnd = headerEnd + closeMatch.index + closeMatch[0].length;
        output += content.slice(i, blockEnd);
        i = blockEnd;
        continue;
      }
    }

    // Skip inline code spans (`...`, ``...``).
    if (content[i] === "`") {
      let tickCount = 1;
      while (content[i + tickCount] === "`") {
        tickCount += 1;
      }
      const closer = "`".repeat(tickCount);
      const closeIndex = content.indexOf(closer, i + tickCount);
      if (closeIndex !== -1) {
        output += content.slice(i, closeIndex + tickCount);
        i = closeIndex + tickCount;
        continue;
      }
      output += closer;
      i += tickCount;
      continue;
    }

    // Preserve escaped dollar signs.
    if (content[i] === "\\" && content[i + 1] === "$") {
      output += "\\$";
      i += 2;
      continue;
    }

    // Existing $$...$$ math blocks or inline expressions.
    if (content[i] === "$" && content[i + 1] === "$") {
      const closeIndex = content.indexOf("$$", i + 2);
      if (closeIndex !== -1) {
        hasMath = true;
        output += content.slice(i, closeIndex + 2);
        i = closeIndex + 2;
        continue;
      }
      output += "$$";
      i += 2;
      continue;
    }

    // Single-dollar inline math candidate (same line, non-currency).
    if (content[i] === "$" && content[i + 1] !== "$") {
      let closeIndex = -1;
      for (let j = i + 1; j < content.length; j += 1) {
        if (content[j] === "\n") {
          break;
        }
        if (content[j] === "\\" && j + 1 < content.length) {
          j += 1;
          continue;
        }
        if (content[j] === "$") {
          if (content[j + 1] === "$") {
            break;
          }
          closeIndex = j;
          break;
        }
      }
      if (closeIndex !== -1) {
        const inner = content.slice(i + 1, closeIndex);
        if (isSafeInlineMath(inner)) {
          hasMath = true;
          output += `$$${inner}$$`;
          i = closeIndex + 1;
          continue;
        }
      }
    }

    output += content[i];
    i += 1;
  }

  return { text: output, hasMath };
}

export function transformMarkdownUrl(url: string): string {
  if (/^file:\/\//i.test(url.trim())) {
    return url;
  }
  return defaultUrlTransform(url);
}

export interface MarkdownContentProps {
  content: string;
  isStreaming?: boolean;
  activeRepoName?: string | null;
  onOpenExplorerFile?: (target: ExplorerFileTarget) => void;
  /** Lets relative links (e.g. between Guide pages) open inside the host instead of being dropped. */
  resolveDocLink?: ResolveDocLink;
}

/**
 * Safely renders assistant GitHub-Flavored Markdown (tables, fenced code blocks,
 * task lists, lazy Mermaid diagrams, optional inline/block math, and sanitized links)
 * without enabling raw HTML execution.
 */
export function MarkdownContent({
  content,
  isStreaming = false,
  activeRepoName = null,
  onOpenExplorerFile,
  resolveDocLink
}: MarkdownContentProps) {
  const gallery = useImageGallery();
  const lightboxImage: GalleryImage | null = gallery.current;
  const [lightboxVideo, setLightboxVideo] = useState<LightboxVideoTarget | null>(null);
  const prepared = useMemo(() => prepareMathContent(content), [content]);
  const explorerLinkCtx = useMemo(
    () => ({ activeRepoName, onOpenExplorerFile }),
    [activeRepoName, onOpenExplorerFile]
  );

  const plainMarkdown = (
    <ReactMarkdown
      remarkPlugins={[remarkGfm]}
      urlTransform={transformMarkdownUrl}
      components={markdownComponents}
    >
      {prepared.text}
    </ReactMarkdown>
  );

  return (
    <StreamingMarkdownContext.Provider value={isStreaming}>
      <DocLinkContext.Provider value={resolveDocLink ?? null}>
        <ExplorerLinkContext.Provider value={explorerLinkCtx}>
          <ImageLightboxContext.Provider value={gallery.open}>
            <VideoLightboxContext.Provider value={setLightboxVideo}>
              <div className="min-w-0 break-words">
                {prepared.hasMath ? (
                  <Suspense fallback={plainMarkdown}>
                    <LazyMathMarkdown
                      content={prepared.text}
                      components={markdownComponents}
                      urlTransform={transformMarkdownUrl}
                    />
                  </Suspense>
                ) : (
                  plainMarkdown
                )}
              </div>
              {lightboxImage && (
                <Suspense fallback={null}>
                  <LazyMediaLightbox
                    open
                    onClose={gallery.close}
                    onPrev={gallery.prev}
                    onNext={gallery.next}
                    position={gallery.position}
                    title={lightboxImage.alt || "Image preview"}
                    ariaLabel={
                      lightboxImage.alt ? `Image preview: ${lightboxImage.alt}` : "Image preview"
                    }
                    media={{ kind: "image", src: lightboxImage.src, alt: lightboxImage.alt }}
                    onDownload={() => downloadImage(lightboxImage.src, lightboxImage.alt || "image.png")}
                    downloadLabel="Download image"
                  />
                </Suspense>
              )}
              {lightboxVideo && (
                <Suspense fallback={null}>
                  <LazyVerificationMediaLightbox
                    open
                    onClose={() => setLightboxVideo(null)}
                    title={lightboxVideo.filename}
                    media={{ kind: "video", src: lightboxVideo.src, filename: lightboxVideo.filename }}
                    onDownload={() => downloadImage(lightboxVideo.src, lightboxVideo.filename)}
                    downloadLabel="Download video"
                  />
                </Suspense>
              )}
            </VideoLightboxContext.Provider>
          </ImageLightboxContext.Provider>
        </ExplorerLinkContext.Provider>
      </DocLinkContext.Provider>
    </StreamingMarkdownContext.Provider>
  );
}
