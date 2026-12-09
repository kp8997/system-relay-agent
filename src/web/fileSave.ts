/**
 * Saving files from the app.
 *
 * A normal browser honours `<a download>`. An iOS/iPadOS home-screen app (standalone PWA) ignores it
 * and opens the file inside the app's own window, which has no toolbar, so the user can't get back.
 * There, the file is fetched and handed to the share sheet (Save to Files, AirDrop, …) instead, so
 * the app never navigates away.
 */

export type SaveSource = { url: string } | { blob: Blob };

export type FileSaveState =
  | { status: "idle" }
  | { status: "preparing"; filename: string }
  /** The file is ready but the share sheet needs a fresh tap (iOS drops the gesture during the fetch). */
  | { status: "ready"; filename: string; file: File }
  | { status: "error"; filename: string; message: string };

let state: FileSaveState = { status: "idle" };
const listeners = new Set<() => void>();

function setState(next: FileSaveState): void {
  state = next;
  for (const listener of listeners) {
    listener();
  }
}

export function getFileSaveState(): FileSaveState {
  return state;
}

export function subscribeFileSave(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function dismissFileSave(): void {
  setState({ status: "idle" });
}

/** True in an iOS/iPadOS home-screen app, where `<a download>` strands the user in a chrome-less viewer. */
export function needsShareSave(): boolean {
  if (typeof navigator === "undefined") {
    return false;
  }
  return (navigator as Navigator & { standalone?: boolean }).standalone === true;
}

function anchorDownload(href: string, filename: string): void {
  const link = document.createElement("a");
  link.href = href;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
}

function canShareFile(file: File): boolean {
  return typeof navigator.share === "function" && typeof navigator.canShare === "function" && navigator.canShare({ files: [file] });
}

async function shareFile(file: File): Promise<"done" | "needs-tap"> {
  try {
    await navigator.share({ files: [file] });
    return "done";
  } catch (error) {
    const name = (error as { name?: string } | null)?.name;
    if (name === "AbortError") {
      return "done"; // The user closed the share sheet.
    }
    if (name === "NotAllowedError") {
      return "needs-tap";
    }
    throw error;
  }
}

/** Download a file, or on an iOS home-screen app, offer it through the share sheet. */
export function saveFile(source: SaveSource, filename: string): void {
  if (!needsShareSave()) {
    if ("url" in source) {
      anchorDownload(source.url, filename);
      return;
    }
    if (typeof URL.createObjectURL !== "function") {
      return;
    }
    const objectUrl = URL.createObjectURL(source.blob);
    anchorDownload(objectUrl, filename);
    URL.revokeObjectURL(objectUrl);
    return;
  }
  void saveViaShareSheet(source, filename);
}

async function saveViaShareSheet(source: SaveSource, filename: string): Promise<void> {
  setState({ status: "preparing", filename });
  try {
    let blob: Blob;
    if ("blob" in source) {
      blob = source.blob;
    } else {
      const response = await fetch(source.url, { credentials: "same-origin" });
      if (!response.ok) {
        throw new Error(`Download failed (${response.status})`);
      }
      blob = await response.blob();
    }
    const file = new File([blob], filename, { type: blob.type || "application/octet-stream" });
    if (!canShareFile(file)) {
      // No file sharing (older iOS): fall back to the plain download rather than doing nothing.
      dismissFileSave();
      const objectUrl = URL.createObjectURL(blob);
      anchorDownload(objectUrl, filename);
      window.setTimeout(() => URL.revokeObjectURL(objectUrl), 60_000);
      return;
    }
    const outcome = await shareFile(file);
    setState(outcome === "done" ? { status: "idle" } : { status: "ready", filename, file });
  } catch (error) {
    setState({
      status: "error",
      filename,
      message: error instanceof Error ? error.message : "Couldn't save the file."
    });
  }
}

/** Second attempt from the sheet's own button, which carries a fresh user gesture. */
export async function shareReadyFile(): Promise<void> {
  if (state.status !== "ready") {
    return;
  }
  const { file, filename } = state;
  try {
    const outcome = await shareFile(file);
    if (outcome === "done") {
      dismissFileSave();
    }
  } catch (error) {
    setState({
      status: "error",
      filename,
      message: error instanceof Error ? error.message : "Couldn't save the file."
    });
  }
}
