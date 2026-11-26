import "@xterm/xterm/css/xterm.css";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import { useCallback, useEffect, useRef, useState } from "react";
import type { TerminalClientMessage, TerminalServerMessage } from "../shared/chat.js";

export interface RepoTerminalProps {
  repoName: string;
  onClose: () => void;
}

type TerminalStatus = "connecting" | "connected" | "disconnected";

/**
 * Lazy-loaded xterm.js terminal bridged over WebSocket to a single-repo jailed
 * `--network=none` Docker container (`/workspace/repo`).
 */
export function RepoTerminal({ repoName, onClose }: RepoTerminalProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const fitAddonRef = useRef<FitAddon | null>(null);

  const [status, setStatus] = useState<TerminalStatus>("connecting");
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [connectNonce, setConnectNonce] = useState<number>(0);

  const sendMessage = useCallback((msg: TerminalClientMessage) => {
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(msg));
    }
  }, []);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) {
      return;
    }

    setStatus("connecting");
    setStatusMessage(null);

    const terminal = new Terminal({
      cursorBlink: true,
      fontSize: 12,
      fontFamily:
        'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace',
      theme: {
        background: "#0d0d10",
        foreground: "#e4e4e7",
        cursor: "#38bdf8",
        selectionBackground: "rgba(56, 189, 248, 0.25)"
      }
    });
    const fitAddon = new FitAddon();
    terminal.loadAddon(fitAddon);
    terminal.open(host);
    fitAddon.fit();

    termRef.current = terminal;
    fitAddonRef.current = fitAddon;

    const wsProtocol = window.location.protocol === "https:" ? "wss:" : "ws:";
    const wsUrl = `${wsProtocol}//${window.location.host}/api/repos/${encodeURIComponent(
      repoName
    )}/terminal/ws`;
    const ws = new WebSocket(wsUrl);
    wsRef.current = ws;

    const sendFitSize = () => {
      try {
        fitAddon.fit();
        sendMessage({ type: "resize", cols: terminal.cols, rows: terminal.rows });
      } catch {
        // ignore resize errors while hidden/unmounting
      }
    };

    ws.addEventListener("open", () => {
      sendFitSize();
    });

    ws.addEventListener("message", (event) => {
      try {
        const msg = JSON.parse(String(event.data)) as TerminalServerMessage;
        if (msg.type === "ready") {
          setStatus("connected");
          setStatusMessage(null);
          sendFitSize();
        } else if (msg.type === "output") {
          terminal.write(msg.data);
        } else if (msg.type === "exit") {
          setStatus("disconnected");
          setStatusMessage(
            `Session exited (${msg.exitCode !== null ? `code ${msg.exitCode}` : "terminated"})`
          );
        } else if (msg.type === "error") {
          setStatusMessage(msg.message);
        }
      } catch {
        // Ignore malformed server frames
      }
    });

    ws.addEventListener("close", () => {
      setStatus("disconnected");
    });

    ws.addEventListener("error", () => {
      setStatus("disconnected");
      setStatusMessage("Terminal WebSocket connection failed");
    });

    const dataDisposable = terminal.onData((data) => {
      sendMessage({ type: "input", data });
    });

    let resizeObserver: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      resizeObserver = new ResizeObserver(() => sendFitSize());
      resizeObserver.observe(host);
    }
    window.addEventListener("resize", sendFitSize);

    return () => {
      window.removeEventListener("resize", sendFitSize);
      resizeObserver?.disconnect();
      dataDisposable.dispose();
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        ws.close();
      }
      wsRef.current = null;
      fitAddonRef.current = null;
      termRef.current = null;
      terminal.dispose();
    };
  }, [repoName, connectNonce, sendMessage]);

  const sendQuickSequence = (data: string) => {
    sendMessage({ type: "input", data });
    termRef.current?.focus();
  };

  const handleClear = () => {
    termRef.current?.clear();
    sendMessage({ type: "input", data: "\x0c" });
    termRef.current?.focus();
  };

  return (
    <div
      data-testid="repo-terminal"
      className="flex h-full min-h-0 flex-col bg-[#0d0d10] text-zinc-100"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-800 bg-zinc-950/90 px-3 py-1.5 text-[11px]">
        <div className="flex items-center gap-2">
          <span className="font-mono font-medium text-zinc-200">
            Terminal · /workspace/repo (offline)
          </span>
          <span
            role="status"
            className={`rounded-full border px-2 py-0.5 text-[10px] ${
              status === "connected"
                ? "border-emerald-500/40 bg-emerald-950/30 text-emerald-300"
                : status === "connecting"
                  ? "border-sky-500/40 bg-sky-950/30 text-sky-300"
                  : "border-zinc-700 bg-zinc-900 text-zinc-400"
            }`}
          >
            {status === "connected"
              ? "Connected"
              : status === "connecting"
                ? "Connecting…"
                : "Disconnected"}
          </span>
          {statusMessage && <span className="text-amber-300">{statusMessage}</span>}
        </div>
        <div className="flex items-center gap-1.5">
          {status === "disconnected" && (
            <button
              type="button"
              onClick={() => setConnectNonce((n) => n + 1)}
              className="cursor-pointer rounded border border-sky-500/40 bg-sky-500/15 px-2 py-0.5 text-[11px] text-sky-200 hover:bg-sky-500/25"
            >
              Reconnect
            </button>
          )}
          <button
            type="button"
            onClick={onClose}
            className="cursor-pointer rounded border border-zinc-700 bg-zinc-900 px-2 py-0.5 text-[11px] text-zinc-300 hover:border-zinc-500"
          >
            Hide
          </button>
        </div>
      </div>

      <div
        aria-label="Mobile terminal quick keys"
        className="flex flex-wrap items-center gap-1 border-b border-zinc-800/80 bg-zinc-950/60 px-2.5 py-1 text-[11px]"
      >
        <button
          type="button"
          onClick={() => sendQuickSequence("\x1b")}
          className="min-h-7 cursor-pointer rounded border border-zinc-800 bg-zinc-900 px-2 font-mono text-zinc-300 hover:border-zinc-600"
        >
          Esc
        </button>
        <button
          type="button"
          onClick={() => sendQuickSequence("\t")}
          className="min-h-7 cursor-pointer rounded border border-zinc-800 bg-zinc-900 px-2 font-mono text-zinc-300 hover:border-zinc-600"
        >
          Tab
        </button>
        <button
          type="button"
          onClick={() => sendQuickSequence("\x03")}
          className="min-h-7 cursor-pointer rounded border border-zinc-800 bg-zinc-900 px-2 font-mono text-zinc-300 hover:border-zinc-600"
        >
          Ctrl+C
        </button>
        <button
          type="button"
          onClick={() => sendQuickSequence("\x1b[A")}
          className="min-h-7 cursor-pointer rounded border border-zinc-800 bg-zinc-900 px-2 font-mono text-zinc-300 hover:border-zinc-600"
        >
          ↑
        </button>
        <button
          type="button"
          onClick={() => sendQuickSequence("\x1b[B")}
          className="min-h-7 cursor-pointer rounded border border-zinc-800 bg-zinc-900 px-2 font-mono text-zinc-300 hover:border-zinc-600"
        >
          ↓
        </button>
        <button
          type="button"
          onClick={handleClear}
          className="min-h-7 cursor-pointer rounded border border-zinc-800 bg-zinc-900 px-2 font-mono text-zinc-300 hover:border-zinc-600"
        >
          Clear
        </button>
      </div>

      <div ref={hostRef} className="min-h-0 flex-1 overflow-hidden p-1.5" />
    </div>
  );
}

export default RepoTerminal;
