import type { SVGProps } from "react";

type IconProps = SVGProps<SVGSVGElement>;

function BaseIcon({
  children,
  className = "h-4 w-4 shrink-0",
  ...props
}: IconProps) {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
      {...props}
    >
      {children}
    </svg>
  );
}

export function PanelLeftIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <rect x="2" y="2.5" width="12" height="11" rx="2" />
      <path d="M6 2.5v11" />
    </BaseIcon>
  );
}

export function RefreshCwIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <path d="M13.5 8a5.5 5.5 0 0 1-9.6 3.7" />
      <path d="M2.5 8a5.5 5.5 0 0 1 9.6-3.7" />
      <path d="M12.5 2.5v2.3h-2.3" />
      <path d="M3.5 13.5v-2.3h2.3" />
    </BaseIcon>
  );
}

export function XIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <path d="M4 4l8 8" />
      <path d="M12 4l-8 8" />
    </BaseIcon>
  );
}

export function PlusIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <path d="M8 3.25v9.5" />
      <path d="M3.25 8h9.5" />
    </BaseIcon>
  );
}

export function FolderGitIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <path d="M2 4.5A1.5 1.5 0 0 1 3.5 3h3l1.3 1.5h4.7A1.5 1.5 0 0 1 14 6v5.5A1.5 1.5 0 0 1 12.5 13h-9A1.5 1.5 0 0 1 2 11.5v-7Z" />
    </BaseIcon>
  );
}

export function FolderTreeIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <path d="M2.5 3.5v8.5h4" />
      <path d="M2.5 7.5h4" />
      <rect x="6.5" y="2" width="7" height="3" rx="0.8" />
      <rect x="6.5" y="6" width="7" height="3" rx="0.8" />
      <rect x="6.5" y="10.5" width="7" height="3" rx="0.8" />
    </BaseIcon>
  );
}

export function GitBranchIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <circle cx="4.5" cy="3.5" r="1.5" />
      <circle cx="4.5" cy="12.5" r="1.5" />
      <circle cx="11.5" cy="5.5" r="1.5" />
      <path d="M4.5 5v6" />
      <path d="M11.5 7c0 2.5-2.5 3.5-7 3.5" />
    </BaseIcon>
  );
}

export function MessageSquareIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <path d="M2.5 4A1.5 1.5 0 0 1 4 2.5h8A1.5 1.5 0 0 1 13.5 4v6A1.5 1.5 0 0 1 12 11.5H6l-3.5 2.5V4Z" />
    </BaseIcon>
  );
}

export function SparklesIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <path d="M8 2.2 9.2 5.8 12.8 7 9.2 8.2 8 11.8 6.8 8.2 3.2 7 6.8 5.8 8 2.2Z" />
      <path d="M12.5 10.5v3" />
      <path d="M11 12h3" />
    </BaseIcon>
  );
}

export function FileTextIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <path d="M4 2.2h5.2L12.5 5.5v8.3H4V2.2Z" />
      <path d="M9 2.2v3.5h3.5" />
      <path d="M6 8.2h4.2" />
      <path d="M6 10.7h4.2" />
    </BaseIcon>
  );
}

export function SlidersIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <path d="M2.5 4.5h11" />
      <path d="M2.5 11.5h11" />
      <circle cx="6" cy="4.5" r="1.5" fill="currentColor" />
      <circle cx="10.5" cy="11.5" r="1.5" fill="currentColor" />
    </BaseIcon>
  );
}

export function FileDiffIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <path d="M4 2.2h5.2L12.5 5.5v8.3H4V2.2Z" />
      <path d="M6.2 7.5h3.6" />
      <path d="M8 5.7v3.6" />
      <path d="M6.2 11.2h3.6" />
    </BaseIcon>
  );
}

export function TerminalIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <rect x="2" y="2.5" width="12" height="11" rx="2" />
      <path d="m5 6 2.5 2L5 10" />
      <path d="M8.5 10h2.5" />
    </BaseIcon>
  );
}

export function ChevronDownIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <path d="m4 6 4 4 4-4" />
    </BaseIcon>
  );
}

export function ChevronUpIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <path d="m4 10 4-4 4 4" />
    </BaseIcon>
  );
}

export function ChevronRightIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <path d="m6 4 4 4-4 4" />
    </BaseIcon>
  );
}

export function CheckCircleIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <circle cx="8" cy="8" r="5.8" />
      <path d="m5.5 8.2 1.7 1.7 3.3-3.5" />
    </BaseIcon>
  );
}

export function CircleIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <circle cx="8" cy="8" r="5.8" />
    </BaseIcon>
  );
}

export function LayersIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <path d="M8 2.5 2.5 5.5 8 8.5l5.5-3L8 2.5Z" />
      <path d="m2.5 8.2 5.5 3 5.5-3" />
      <path d="m2.5 11 5.5 3 5.5-3" />
    </BaseIcon>
  );
}

export function TrashIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <path d="M3 4.5h10" />
      <path d="M6 4.5V3h4v1.5" />
      <path d="M4.5 4.5v8.5h7V4.5" />
    </BaseIcon>
  );
}
