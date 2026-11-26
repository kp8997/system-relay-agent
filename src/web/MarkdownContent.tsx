import { isValidElement, type ReactNode, useState } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";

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

const markdownComponents: Components = {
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
    const safeHref = sanitizeHref(href);
    if (!safeHref) {
      return <span className="text-zinc-300">{children}</span>;
    }
    const external = safeHref.startsWith("http:") || safeHref.startsWith("https:");
    return (
      <a
        href={safeHref}
        {...(external ? { target: "_blank", rel: "noopener noreferrer" } : {})}
        className="text-sky-400 underline decoration-sky-400/50 underline-offset-2 transition hover:text-sky-300"
      >
        {children}
      </a>
    );
  },
  pre: ({ children }) => {
    const childElement = Array.isArray(children) ? children[0] : children;
    if (isValidElement<{ className?: string; children?: ReactNode }>(childElement)) {
      const match = /language-([\w-]+)/.exec(childElement.props.className ?? "");
      const language = match?.[1] ?? "text";
      const code = extractTextContent(childElement.props.children);
      return <CodeBlock language={language} code={code} />;
    }
    return <CodeBlock language="text" code={extractTextContent(children)} />;
  },
  code: ({ children }) => (
    <code className="rounded-md bg-zinc-800/90 px-1.5 py-0.5 font-mono text-[12.5px] text-amber-200/90">
      {children}
    </code>
  ),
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

export interface MarkdownContentProps {
  content: string;
}

/**
 * Safely renders assistant GitHub-Flavored Markdown (tables, fenced code blocks,
 * task lists, and sanitized links) without enabling raw HTML execution.
 */
export function MarkdownContent({ content }: MarkdownContentProps) {
  return (
    <div className="min-w-0 break-words">
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={markdownComponents}>
        {content}
      </ReactMarkdown>
    </div>
  );
}
