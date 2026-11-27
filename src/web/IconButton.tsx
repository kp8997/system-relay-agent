import { forwardRef, type ButtonHTMLAttributes, type ReactNode } from "react";

export interface IconButtonProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, "children"> {
  label: string;
  tooltip?: string;
  active?: boolean;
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
