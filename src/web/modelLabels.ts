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
