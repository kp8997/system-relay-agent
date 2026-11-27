/**
 * Compact Antigravity-style relative time formatter (`now`, `5m`, `14h`, `2d`, `2mo`, `1y`).
 */
export function formatRelativeTimeShort(
  iso: string | undefined,
  nowMs = Date.now()
): string {
  if (!iso) {
    return "";
  }
  const parsedMs = Date.parse(iso);
  if (!Number.isFinite(parsedMs)) {
    return "";
  }
  const diffSec = Math.max(0, Math.floor((nowMs - parsedMs) / 1000));
  if (diffSec < 60) {
    return "now";
  }
  if (diffSec < 3600) {
    return `${Math.floor(diffSec / 60)}m`;
  }
  if (diffSec < 86400) {
    return `${Math.floor(diffSec / 3600)}h`;
  }
  if (diffSec < 86400 * 30) {
    return `${Math.floor(diffSec / 86400)}d`;
  }
  if (diffSec < 86400 * 365) {
    return `${Math.floor(diffSec / (86400 * 30))}mo`;
  }
  return `${Math.floor(diffSec / (86400 * 365))}y`;
}

/**
 * Human-readable full local timestamp for hover tooltips.
 */
export function formatFullTimestamp(iso: string | undefined): string {
  if (!iso) {
    return "";
  }
  const parsedMs = Date.parse(iso);
  if (!Number.isFinite(parsedMs)) {
    return "";
  }
  return `Updated ${new Date(parsedMs).toLocaleString()}`;
}
