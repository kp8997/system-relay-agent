/**
 * Shared helpers for long expandable transcript sections ("Worked for…", "Reasoning").
 *
 * While a section is open its header sticks to the top of the chat scroller, so it can be
 * collapsed from anywhere inside it. Collapsing (from the sticky header or the footer button)
 * scrolls the header back into view so the reader lands where the section started instead of
 * somewhere further down the transcript.
 */

/** Classes for a section header while its section is open. Matches the chat canvas colour. */
export const STICKY_SECTION_HEADER_CLASS =
  "sticky top-0 z-10 bg-[#0f0f11]/95 backdrop-blur-sm";

/** Scroll the header back into view after its section collapses (next frame, after layout). */
export function revealSectionHeader(header: HTMLElement | null): void {
  if (!header) {
    return;
  }
  const run = () => {
    if (typeof header.scrollIntoView === "function") {
      header.scrollIntoView({ block: "nearest" });
    }
  };
  if (typeof requestAnimationFrame === "function") {
    requestAnimationFrame(run);
  } else {
    run();
  }
}

export interface SectionCollapseFooterProps {
  label: string;
  onCollapse: () => void;
}

/** Quiet "Collapse ↑" control rendered at the end of an open section. */
export function SectionCollapseFooter({ label, onCollapse }: SectionCollapseFooterProps) {
  return (
    <button
      type="button"
      aria-label={label}
      onClick={onCollapse}
      className="mt-1 inline-flex min-h-8 items-center gap-1 self-start rounded-md px-2 py-1 text-[11px] font-medium text-zinc-500 transition hover:bg-zinc-900/70 hover:text-zinc-200 focus-visible:ring-2 focus-visible:ring-zinc-400"
    >
      <svg
        width="12"
        height="12"
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        aria-hidden="true"
      >
        <path d="M4 10 8 6l4 4" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
      Collapse
    </button>
  );
}
