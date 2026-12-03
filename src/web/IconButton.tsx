import { forwardRef, type ButtonHTMLAttributes, type ReactNode } from "react";

export interface IconButtonProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, "children"> {
  label: string;
  tooltip?: string;
  active?: boolean;
  tone?: "default" | "accent" | "danger";
  size?: "sm" | "md";
  children: ReactNode;
}

/**
 * Accessible square icon button with consistent Antigravity monochrome hover/active
 * treatment, tooltip (`title`), `aria-label`, and mobile-safe touch targets.
 */
export const IconButton = forwardRef<HTMLButtonElement, IconButtonProps>(function IconButton(
  {
    label,
    tooltip,
    active = false,
    tone = "default",
    size = "md",
    type = "button",
    className = "",
    children,
    ...props
  },
  ref
) {
  const sizeClasses =
    size === "sm"
      ? "min-h-8 min-w-8 sm:min-h-7 sm:min-w-7 rounded-lg p-1.5"
      : "min-h-10 min-w-10 sm:min-h-8 sm:min-w-8 rounded-lg p-1.5";

  const toneClasses = active
    ? "border-zinc-600 bg-zinc-800 text-zinc-100"
    : tone === "accent"
      ? "border-sky-500/40 bg-sky-500/15 text-sky-200 hover:border-sky-400/60 hover:bg-sky-500/25 hover:text-sky-100"
      : tone === "danger"
        ? "border-zinc-800 bg-zinc-900 text-rose-300 hover:border-rose-500/40 hover:bg-rose-500/15 hover:text-rose-200"
        : "border-zinc-800 bg-zinc-900 text-zinc-300 hover:border-zinc-700 hover:bg-zinc-800/80 hover:text-zinc-100";

  return (
    <button
      ref={ref}
      type={type}
      aria-label={label}
      title={tooltip ?? label}
      className={`inline-flex shrink-0 cursor-pointer items-center justify-center border transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400 disabled:cursor-not-allowed disabled:opacity-50 ${sizeClasses} ${toneClasses} ${className}`.trim()}
      {...props}
    >
      {children}
    </button>
  );
});
