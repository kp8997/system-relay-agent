import { describe, expect, it } from "vitest";
import { computeMenuPosition } from "../ApprovalActionMenu";

const viewport = { width: 1000, height: 700 };

describe("computeMenuPosition", () => {
  it("opens below and right-aligned when there is room", () => {
    const pos = computeMenuPosition({ top: 100, bottom: 130, right: 500 }, 180, viewport);
    expect(pos).toEqual({ top: 134, left: 500 - 224 });
  });

  it("flips above the trigger near the bottom edge", () => {
    const pos = computeMenuPosition({ top: 620, bottom: 650, right: 500 }, 180, viewport);
    expect(pos.top).toBe(620 - 4 - 180);
  });

  it("clamps horizontally inside the viewport", () => {
    expect(computeMenuPosition({ top: 100, bottom: 130, right: 100 }, 180, viewport).left).toBe(8);
    expect(computeMenuPosition({ top: 100, bottom: 130, right: 2000 }, 180, viewport).left).toBe(
      1000 - 8 - 224
    );
  });

  it("stays on screen when neither side fits", () => {
    const pos = computeMenuPosition({ top: 150, bottom: 180, right: 500 }, 400, { width: 1000, height: 300 });
    expect(pos.top).toBeGreaterThanOrEqual(8);
  });
});
