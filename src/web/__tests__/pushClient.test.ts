// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest";
import { detectPushSupport, parseDeepLink } from "../pushClient.js";

describe("pushClient", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("parses notification deep links", () => {
    expect(parseDeepLink("/?session=s1&notification=n1")).toEqual({ sessionId: "s1", notificationId: "n1" });
    expect(parseDeepLink("https://relay.ts.net/?session=s2")).toEqual({ sessionId: "s2", notificationId: null });
    expect(parseDeepLink("/")).toBeNull();
  });

  it("asks iPhone Safari tabs to use the Home Screen app", () => {
    vi.stubGlobal("navigator", {
      ...navigator,
      userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Safari/604.1",
      maxTouchPoints: 5,
      standalone: false
    });
    expect(detectPushSupport()).toEqual({ state: "needs-home-screen" });
  });
});
