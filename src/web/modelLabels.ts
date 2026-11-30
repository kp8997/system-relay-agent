/**
 * Model and effort menus: the relay's "no override" entry and an agent's own "default" entry mean the
 * same thing (the agent picks), so show one entry, named with what it resolves to.
 * Claude sends that in the default option's description, e.g. "Opus 5.5".
 */
export interface LabelledChoice {
  value: string;
  name: string;
  description?: string;
}

export const AGENT_DEFAULT_VALUE = "default";

/** "Default (recommended) · Opus 5.5" when the agent says what its default is; else `fallback`. */
export function defaultChoiceLabel(choices: readonly LabelledChoice[], fallback: string): string {
  const agentDefault = choices.find((choice) => choice.value === AGENT_DEFAULT_VALUE);
  if (!agentDefault) {
    return fallback;
  }
  const resolved = agentDefault.description?.trim();
  return resolved ? `${agentDefault.name} · ${resolved}` : agentDefault.name;
}

/** The agent's choices without its own "default" entry (the relay's empty value stands for it). */
export function withoutAgentDefault<T extends LabelledChoice>(choices: readonly T[]): T[] {
  return choices.filter((choice) => choice.value !== AGENT_DEFAULT_VALUE);
}

/** A stored "default" is the same as no override. */
export function selectValue(value: string | null | undefined): string {
  return !value || value === AGENT_DEFAULT_VALUE ? "" : value;
}

export interface ModelGroup<T extends LabelledChoice> {
  /** Short family header, e.g. "Claude". */
  label: string;
  choices: T[];
}

const MODEL_FAMILIES: ReadonlyArray<{ label: string; pattern: RegExp }> = [
  { label: "Claude", pattern: /claude|opus|sonnet|haiku|fable/i },
  { label: "Gemini", pattern: /gemini/i },
  { label: "OpenAI", pattern: /gpt|\bo\d/i }
];

/** Which LLM family a model belongs to, from its id or display name; "Other" when unknown. */
export function modelFamily(choice: LabelledChoice): string {
  const haystack = `${choice.value} ${choice.name}`;
  return MODEL_FAMILIES.find((family) => family.pattern.test(haystack))?.label ?? "Other";
}

/**
 * Models under small family headers (Claude, Gemini, OpenAI, Other), for `<optgroup>`s.
 * Groups appear in the order the agent first lists them; models keep their order inside a group.
 */
export function groupModelChoices<T extends LabelledChoice>(choices: readonly T[]): ModelGroup<T>[] {
  const groups = new Map<string, T[]>();
  for (const choice of choices) {
    const label = modelFamily(choice);
    const bucket = groups.get(label);
    if (bucket) {
      bucket.push(choice);
    } else {
      groups.set(label, [choice]);
    }
  }
  return [...groups].map(([label, grouped]) => ({ label, choices: grouped }));
}
