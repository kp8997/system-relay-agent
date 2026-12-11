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

export function ChevronLeftIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <path d="m10 4-4 4 4 4" />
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

export function CodeIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <path d="m5.5 4.5-3 3.5 3 3.5" />
      <path d="m10.5 4.5 3 3.5-3 3.5" />
      <path d="m9 3-2 10" />
    </BaseIcon>
  );
}

export function EyeIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <path d="M1.8 8s2.3-4.2 6.2-4.2S14.2 8 14.2 8s-2.3 4.2-6.2 4.2S1.8 8 1.8 8Z" />
      <circle cx="8" cy="8" r="1.8" />
    </BaseIcon>
  );
}

export function MaximizeIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <path d="M10 2.5h3.5V6" />
      <path d="M6 13.5H2.5V10" />
      <path d="M13.5 2.5 9.3 6.7" />
      <path d="M2.5 13.5 6.7 9.3" />
    </BaseIcon>
  );
}

export function DownloadIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <path d="M8 2.5v7.5" />
      <path d="m5 7.2 3 3 3-3" />
      <path d="M3 12.8h10" />
    </BaseIcon>
  );
}

export function CopyIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <rect x="5.5" y="5.5" width="8" height="8" rx="1.5" />
      <path d="M3 10.5V3.5A1 1 0 0 1 4 2.5h7" />
    </BaseIcon>
  );
}

export function CheckIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <path d="m3.5 8.5 3 3 6-6.5" />
    </BaseIcon>
  );
}

export function ImageIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <rect x="2" y="3" width="12" height="10" rx="1.8" />
      <circle cx="5.5" cy="6.2" r="1.1" fill="currentColor" stroke="none" />
      <path d="m3.2 11.5 3.3-3.2 2.4 2.2 2.1-2 2.5 3" />
    </BaseIcon>
  );
}

export function ZoomInIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <circle cx="7.2" cy="7.2" r="4.5" />
      <path d="m10.6 10.6 2.9 2.9" />
      <path d="M7.2 5.2v4" />
      <path d="M5.2 7.2h4" />
    </BaseIcon>
  );
}

export function ZoomOutIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <circle cx="7.2" cy="7.2" r="4.5" />
      <path d="m10.6 10.6 2.9 2.9" />
      <path d="M5.2 7.2h4" />
    </BaseIcon>
  );
}

export function FolderIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <path d="M2 4.5A1.5 1.5 0 0 1 3.5 3h3l1.3 1.5h4.7A1.5 1.5 0 0 1 14 6v5.5A1.5 1.5 0 0 1 12.5 13h-9A1.5 1.5 0 0 1 2 11.5v-7Z" />
    </BaseIcon>
  );
}

export function FolderOpenIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <path d="M2 4.5A1.5 1.5 0 0 1 3.5 3h2.8l1.2 1.4h4.5a1.5 1.5 0 0 1 1.5 1.5v1.1" />
      <path d="M2 6.8h10.7a1.3 1.3 0 0 1 1.25 1.66l-1.15 4a1.3 1.3 0 0 1-1.25.94H3.2A1.2 1.2 0 0 1 2 12.2V6.8Z" />
    </BaseIcon>
  );
}

export function CrosshairIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <circle cx="8" cy="8" r="4.5" />
      <circle cx="8" cy="8" r="1.2" fill="currentColor" stroke="none" />
      <path d="M8 1.5v2" />
      <path d="M8 12.5v2" />
      <path d="M1.5 8h2" />
      <path d="M12.5 8h2" />
    </BaseIcon>
  );
}

export function CollapseAllIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <rect x="3" y="2.5" width="10" height="4" rx="1" />
      <rect x="3" y="9.5" width="10" height="4" rx="1" />
      <path d="M5.5 6.5 8 4.2l2.5 2.3" />
      <path d="M5.5 9.5 8 11.8l2.5-2.3" />
    </BaseIcon>
  );
}

export function SubagentIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <circle cx="4" cy="4" r="1.5" />
      <circle cx="12" cy="4.5" r="1.5" />
      <circle cx="12" cy="11.5" r="1.5" />
      <path d="M5.5 4.2h5" />
      <path d="M4 5.5v3a3 3 0 0 0 3 3h3.5" />
    </BaseIcon>
  );
}

export function ClockIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <circle cx="8" cy="8" r="5.5" />
      <path d="M8 5v3.2l2.2 1.4" />
    </BaseIcon>
  );
}

export function RotateCcwIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <path d="M2.5 8a5.5 5.5 0 1 0 1.4-3.7" />
      <path d="M2.5 2.5v2.8h2.8" />
    </BaseIcon>
  );
}

export function Undo2Icon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <path d="M6 4.5 2.8 7.7 6 10.9" />
      <path d="M3.2 7.7H10a3.3 3.3 0 0 1 0 6.6H8" />
    </BaseIcon>
  );
}

export function BellIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <path d="M4.2 6.8a3.8 3.8 0 0 1 7.6 0c0 2.7.9 4 1.7 4.7H2.5c.8-.7 1.7-2 1.7-4.7Z" />
      <path d="M6.6 13.2a1.6 1.6 0 0 0 2.8 0" />
    </BaseIcon>
  );
}

export function MoreVerticalIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <circle cx="8" cy="3.5" r="0.9" fill="currentColor" stroke="none" />
      <circle cx="8" cy="8" r="0.9" fill="currentColor" stroke="none" />
      <circle cx="8" cy="12.5" r="0.9" fill="currentColor" stroke="none" />
    </BaseIcon>
  );
}

export function PinIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <path d="M9.8 2.5 13.5 6.2l-2.1.7-2.3 2.3.3 2.6-1 1-2.1-2.1-3 3" />
      <path d="M4.3 8.6 7.4 11.7" />
      <path d="M6.4 6.5l2.3-2.3.7-2.1" />
    </BaseIcon>
  );
}

export function PencilIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <path d="M10.8 2.7a1.5 1.5 0 0 1 2.1 2.1L5.6 12.1 2.8 13l.9-2.8 7.1-7.5Z" />
      <path d="M9.6 3.9l2.5 2.5" />
    </BaseIcon>
  );
}

export function ZapIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <path d="M9 1.8 3.6 8.9h4.2L7 14.2l5.4-7.1H8.2L9 1.8Z" />
    </BaseIcon>
  );
}

export function SearchIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <circle cx="7" cy="7" r="4.5" />
      <path d="m10.4 10.4 3.1 3.1" />
    </BaseIcon>
  );
}

export function UploadIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <path d="M8 10.5V3" />
      <path d="m5 5.8 3-3 3 3" />
      <path d="M3 12.8h10" />
    </BaseIcon>
  );
}

export function ArrowLeftIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <path d="M13 8H3.5" />
      <path d="m7.2 4-4 4 4 4" />
    </BaseIcon>
  );
}

export function PlayIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <path d="M4.5 3.2 12.5 8l-8 4.8V3.2Z" />
    </BaseIcon>
  );
}

export function SquareIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <rect x="4" y="4" width="8" height="8" rx="1.2" />
    </BaseIcon>
  );
}

export function ArchiveIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <rect x="2.2" y="3" width="11.6" height="3" rx="0.8" />
      <path d="M3.2 6v6.5a1 1 0 0 0 1 1h7.6a1 1 0 0 0 1-1V6" />
      <path d="M6.4 9.2h3.2" />
    </BaseIcon>
  );
}

export function PaperclipIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <path d="m11.8 6.5-5 5a2.6 2.6 0 0 1-3.7-3.7l5.4-5.4a1.7 1.7 0 0 1 2.4 2.4l-5.3 5.3a.8.8 0 0 1-1.1-1.1l4.6-4.6" />
    </BaseIcon>
  );
}

export function LockIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <rect x="3.5" y="7.2" width="9" height="6.3" rx="1.4" />
      <path d="M5.5 7.2V5.3a2.5 2.5 0 0 1 5 0v1.9" />
    </BaseIcon>
  );
}

export function ExternalLinkIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <path d="M9.5 2.5h4v4" />
      <path d="M13.5 2.5 7.2 8.8" />
      <path d="M11.5 8.8v3.7a1 1 0 0 1-1 1H3.5a1 1 0 0 1-1-1V5.5a1 1 0 0 1 1-1h3.7" />
    </BaseIcon>
  );
}

export function BrainIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <path d="M8 3.2v9.6" />
      <path d="M8 4.4a2.3 2.3 0 0 0-4.2-.1 2.2 2.2 0 0 0-.8 3.8 2.2 2.2 0 0 0 1 3.7A2.1 2.1 0 0 0 8 11.6" />
      <path d="M8 4.4a2.3 2.3 0 0 1 4.2-.1 2.2 2.2 0 0 1 .8 3.8 2.2 2.2 0 0 1-1 3.7A2.1 2.1 0 0 1 8 11.6" />
      <path d="M5.2 6.8h1.2" />
      <path d="M9.6 8.8h1.2" />
    </BaseIcon>
  );
}

export function LinkIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <path d="M6.8 9.2a2.8 2.8 0 0 0 4 .2l2-2a2.8 2.8 0 1 0-4-4l-1.1 1.1" />
      <path d="M9.2 6.8a2.8 2.8 0 0 0-4-.2l-2 2a2.8 2.8 0 1 0 4 4l1.1-1.1" />
    </BaseIcon>
  );
}

export function DatabaseIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <ellipse cx="8" cy="4" rx="5" ry="1.8" />
      <path d="M3 4v8c0 1 2.2 1.8 5 1.8s5-.8 5-1.8V4" />
      <path d="M3 8c0 1 2.2 1.8 5 1.8s5-.8 5-1.8" />
    </BaseIcon>
  );
}

export function ExpandWideIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <path d="M2.5 8h11" />
      <path d="M5 5.5 2.5 8 5 10.5" />
      <path d="M11 5.5 13.5 8 11 10.5" />
    </BaseIcon>
  );
}

export function ShrinkWideIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <path d="M2.5 8h3.5" />
      <path d="M10 8h3.5" />
      <path d="M4 5.5 6.5 8 4 10.5" />
      <path d="M12 5.5 9.5 8 12 10.5" />
    </BaseIcon>
  );
}

export function ColumnsIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <rect x="2" y="3" width="12" height="10" rx="1.5" />
      <path d="M8 3v10" />
    </BaseIcon>
  );
}

export function PanelTopIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <rect x="2" y="3" width="12" height="10" rx="1.5" />
      <path d="M2 6.5h12" />
    </BaseIcon>
  );
}

export function PauseIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <path d="M5.5 3.5v9" />
      <path d="M10.5 3.5v9" />
    </BaseIcon>
  );
}

export function MicIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <rect x="5.75" y="1.75" width="4.5" height="8" rx="2.25" />
      <path d="M3.25 7.5a4.75 4.75 0 0 0 9.5 0" />
      <path d="M8 12.25v2" />
    </BaseIcon>
  );
}

export function ClipboardIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <rect x="3.5" y="3.5" width="9" height="10.5" rx="1.4" />
      <path d="M6 3.5V2.7a.7.7 0 0 1 .7-.7h2.6a.7.7 0 0 1 .7.7v.8" />
      <path d="M5.8 7.5h4.4" />
      <path d="M5.8 10.2h3" />
    </BaseIcon>
  );
}
