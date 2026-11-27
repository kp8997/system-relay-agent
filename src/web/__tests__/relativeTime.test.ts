import { describe, expect, it } from "vitest";
import { formatFullTimestamp, formatRelativeTimeShort } from "../relativeTime.js";

const NOW = Date.UTC(2026, 10, 27, 12, 0, 0);

function agoMs(ms: number): string {
  return new Date(NOW - ms).toISOString();
}

describe("formatRelativeTimeShort", () => {
  it("formats sub-minute, minute, hour, day, month, and year spans compactly", () => {
    expect(formatRelativeTimeShort(agoMs(15_000), NOW)).toBe("now");
    expect(formatRelativeTimeShort(agoMs(5 * 60_000), NOW)).toBe("5m");
    expect(formatRelativeTimeShort(agoMs(14 * 3_600_000), NOW)).toBe("14h");
    expect(formatRelativeTimeShort(agoMs(2 * 86_400_000), NOW)).toBe("2d");
    expect(formatRelativeTimeShort(agoMs(15 * 86_400_000), NOW)).toBe("15d");
    expect(formatRelativeTimeShort(agoMs(65 * 86_400_000), NOW)).toBe("2mo");
    expect(formatRelativeTimeShort(agoMs(400 * 86_400_000), NOW)).toBe("1y");
  });

  it("clamps future timestamps to 'now' and returns empty string for missing or invalid input", () => {
    expect(formatRelativeTimeShort(new Date(NOW + 60_000).toISOString(), NOW)).toBe("now");
    expect(formatRelativeTimeShort(undefined, NOW)).toBe("");
    expect(formatRelativeTimeShort("", NOW)).toBe("");
    expect(formatRelativeTimeShort("not-a-date", NOW)).toBe("");
    expect(formatFullTimestamp("not-a-date")).toBe("");
    expect(formatFullTimestamp(new Date(NOW).toISOString())).toMatch(/^Updated /);
  });
});
