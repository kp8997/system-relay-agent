import { IconButton } from "./IconButton.js";
import {
  BrainIcon,
  FileTextIcon,
  FolderTreeIcon,
  GitBranchIcon,
  MessageSquareIcon,
  SlidersIcon,
  SparklesIcon
} from "./icons.js";

export type ActivityRailTab =
  | "sessions"
  | "brain"
  | "files"
  | "source-control"
  | "skills"
  | "documents"
  | "provider";

export interface ActivityRailProps {
  activeTab: ActivityRailTab;
  onSelectTab: (tab: ActivityRailTab) => void;
  dirtyFileCount?: number;
  hasActiveSession?: boolean;
}

/**
 * Slim VS Code / Antigravity vertical Activity Rail pinned on the left side of the
 * workspace sidebar. Houses Sessions, Files, Source Control, Skills, Documents, and
 * bottom-pinned Provider controls.
 */
export function ActivityRail({
  activeTab,
  onSelectTab,
  dirtyFileCount = 0,
  hasActiveSession = false
}: ActivityRailProps) {
  return (
    <nav
      aria-label="Activity rail"
      className="flex w-12 shrink-0 flex-col items-center gap-1.5 border-r border-zinc-800/80 bg-[#141416] pt-[max(0.625rem,env(safe-area-inset-top))] pb-[max(0.625rem,env(safe-area-inset-bottom))] lg:py-2.5"
    >
      <IconButton
        label="Sessions"
        tooltip="Sessions & Chat"
        active={activeTab === "sessions"}
        aria-pressed={activeTab === "sessions"}
        onClick={() => onSelectTab("sessions")}
      >
        <MessageSquareIcon />
      </IconButton>

      <IconButton
        label="Brain"
        tooltip="Second Brain & Memory"
        active={activeTab === "brain"}
        aria-pressed={activeTab === "brain"}
        onClick={() => onSelectTab("brain")}
      >
        <BrainIcon />
      </IconButton>

      <IconButton
        label="Files"
        tooltip={hasActiveSession ? "Files Explorer" : "Files (select a session)"}
        active={activeTab === "files"}
        aria-pressed={activeTab === "files"}
        disabled={!hasActiveSession}
        onClick={() => onSelectTab("files")}
      >
        <FolderTreeIcon />
      </IconButton>

      <div className="relative">
        <IconButton
          label="Source Control"
          tooltip={hasActiveSession ? "Source Control (Git)" : "Source Control (select a session)"}
          active={activeTab === "source-control"}
          aria-pressed={activeTab === "source-control"}
          disabled={!hasActiveSession}
          onClick={() => onSelectTab("source-control")}
        >
          <GitBranchIcon />
        </IconButton>
        {dirtyFileCount > 0 && (
          <span
            aria-label={`${dirtyFileCount} changed files`}
            className="pointer-events-none absolute -top-1 -right-1 inline-flex min-w-4 items-center justify-center rounded-full bg-sky-500 px-1 font-mono text-[9px] font-semibold leading-tight text-zinc-950 tabular-nums"
          >
            {dirtyFileCount > 99 ? "99+" : dirtyFileCount}
          </span>
        )}
      </div>

      <IconButton
        label="Skills"
        tooltip="Workspace Skills"
        active={activeTab === "skills"}
        aria-pressed={activeTab === "skills"}
        onClick={() => onSelectTab("skills")}
      >
        <SparklesIcon />
      </IconButton>

      <IconButton
        label="Documents"
        tooltip="Documents"
        active={activeTab === "documents"}
        aria-pressed={activeTab === "documents"}
        onClick={() => onSelectTab("documents")}
      >
        <FileTextIcon />
      </IconButton>

      <div className="mt-auto">
        <IconButton
          label="Provider"
          tooltip="Provider Inspector"
          active={activeTab === "provider"}
          aria-pressed={activeTab === "provider"}
          onClick={() => onSelectTab("provider")}
        >
          <SlidersIcon />
        </IconButton>
      </div>
    </nav>
  );
}
