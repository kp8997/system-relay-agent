import "katex/dist/katex.min.css";
import ReactMarkdown, { type Components } from "react-markdown";
import rehypeKatex from "rehype-katex";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";

export interface MathMarkdownProps {
  content: string;
  components: Components;
  urlTransform?: (url: string) => string;
}

const remarkPlugins = [remarkGfm, [remarkMath, { singleDollarTextMath: false }]] as unknown as NonNullable<
  Parameters<typeof ReactMarkdown>[0]["remarkPlugins"]
>;

const rehypePlugins = [[rehypeKatex, { strict: false }]] as unknown as NonNullable<
  Parameters<typeof ReactMarkdown>[0]["rehypePlugins"]
>;

/**
 * Lazy-loaded markdown renderer that pulls `remark-math`, `rehype-katex`, and
 * `katex` CSS only when renderable LaTeX delimiters are present.
 */
export function MathMarkdown({ content, components, urlTransform }: MathMarkdownProps) {
  return (
    <ReactMarkdown
      remarkPlugins={remarkPlugins}
      rehypePlugins={rehypePlugins}
      urlTransform={urlTransform}
      components={components}
    >
      {content}
    </ReactMarkdown>
  );
}

export default MathMarkdown;
