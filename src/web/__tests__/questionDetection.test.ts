import { describe, expect, it } from "vitest";
import {
  detectAssistantQuestion,
  detectTextQuestion,
  extractRelayQuestionBlock,
  formatQuestionAnswer
} from "../questionDetection.js";

const GIT_IDENTITY_REPLY = `Git has no author identity configured here, so my commit failed. Which identity should I use for the commit (it becomes public on GitHub)?

- [1] Name 'Khang Phan' with GitHub noreply email (I'll need your noreply address, e.g. ID+kp8997@users.noreply.github.com)
- [2] Name 'Khang Phan' with kp080997@gmail.com
- [3] Same as the earlier commit: Relay System invisibledark3@gmail.com`;

describe("detectTextQuestion", () => {
  it("detects bracketed options after a question (the real git identity reply)", () => {
    const result = detectTextQuestion(GIT_IDENTITY_REPLY);
    expect(result?.source).toBe("text");
    expect(result?.question).toMatch(/^Git has no author identity.*GitHub\)\?$/);
    expect(result?.options.map((o) => o.marker)).toEqual(["1", "2", "3"]);
    expect(result?.options[2]).toMatchObject({
      label: "Same as the earlier commit",
      description: "Relay System invisibledark3@gmail.com"
    });
  });

  it("detects numbered and lettered lists, with a short closing line", () => {
    const numbered = detectTextQuestion(
      "Which layout do you prefer?\n\n1. Single column\n2) Two columns\n3. Grid\n\nLet me know."
    );
    expect(numbered?.options.map((o) => o.label)).toEqual(["Single column", "Two columns", "Grid"]);

    const lettered = detectTextQuestion(
      "How should I proceed?\n- **Option A** — Ship now\n- **Option B** — Add tests first"
    );
    expect(lettered?.options.map((o) => o.marker)).toEqual(["A", "B"]);
    expect(lettered?.options[0]?.label).toBe("Ship now");
  });

  it("ignores lists that are not questions, not at the end, not sequential, or inside code", () => {
    expect(detectTextQuestion("Steps I took:\n1. Read files\n2. Ran tests")).toBeNull();
    expect(
      detectTextQuestion(
        "Which one?\n1. A\n2. B\n\nHere is a long explanation that continues the reply well beyond a short closing line and keeps going with detail after detail so it is clearly not a sign-off."
      )
    ).toBeNull();
    expect(detectTextQuestion("Which one?\n1. A\n3. B")).toBeNull();
    expect(detectTextQuestion("Which one?\n1. Only one")).toBeNull();
    expect(detectTextQuestion("Which one?\n```\n1. A\n2. B\n```")).toBeNull();
    expect(
      detectTextQuestion("Pick?\n1. a\n2. b\n3. c\n4. d\n5. e\n6. f\n7. g")
    ).toBeNull();
  });
});

describe("extractRelayQuestionBlock", () => {
  it("parses a fenced relay-question block", () => {
    const content = [
      "I need one decision first.",
      "```relay-question",
      '{"question":"Which identity?","options":[{"label":"Noreply","description":"Private"},"Gmail"],"multiSelect":true,"allowFreeText":false}',
      "```"
    ].join("\n");
    const result = extractRelayQuestionBlock(content);
    expect(result).toEqual({
      source: "block",
      question: "Which identity?",
      options: [
        { id: "opt-1", label: "Noreply", description: "Private", marker: "1" },
        { id: "opt-2", label: "Gmail", description: undefined, marker: "2" }
      ],
      multiSelect: true,
      allowFreeText: false
    });
  });

  it("returns null for partial (streaming) or invalid JSON", () => {
    expect(extractRelayQuestionBlock('```relay-question\n{"question":"Which')).toBeNull();
    expect(extractRelayQuestionBlock("```relay-question\nnot json\n```")).toBeNull();
  });

  it("prefers the block over a text list", () => {
    const content = `Which one?\n1. A\n2. B\n\`\`\`relay-question\n{"question":"Real?","options":["X","Y"]}\n\`\`\``;
    expect(detectAssistantQuestion(content)?.question).toBe("Real?");
  });
});

describe("formatQuestionAnswer", () => {
  const question = detectTextQuestion(GIT_IDENTITY_REPLY)!;

  it("cites the chosen option marker and label", () => {
    expect(formatQuestionAnswer(question, ["opt-3"], "")).toBe(
      "Option 3: Same as the earlier commit"
    );
  });

  it("supports multiple options plus a note, or free text only", () => {
    expect(formatQuestionAnswer(question, ["opt-1", "opt-2"], "use noreply 123")).toBe(
      "Options 1, 2: Name 'Khang Phan' with GitHub noreply email (I'll need your noreply address, e.g. ID+kp8997@users.noreply.github.com); Name 'Khang Phan' with kp080997@gmail.com\n\nuse noreply 123"
    );
    expect(formatQuestionAnswer(question, [], "  something else ")).toBe("something else");
  });
});
