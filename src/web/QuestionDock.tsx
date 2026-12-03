import { useCallback, useEffect, useId, useRef, useState } from "react";
import { ChevronDownIcon, ChevronUpIcon } from "./icons.js";
import { isEditableTarget, useEscapeLayer, useHasBlockingOverlay } from "./keyboardLayers.js";
import { formatQuestionAnswer, type DetectedQuestion } from "./questionDetection.js";

export interface QuestionDockProps {
  question: DetectedQuestion;
  busy?: boolean;
  onSubmit: (answer: string) => void;
  onDismiss: () => void;
}

/**
 * Clickable answer form for a question the agent asked in its last reply, docked above the
 * composer so it never scrolls out of view. Single-select answers on click (or 1–9); multi-select
 * uses checkboxes and Submit; "Other…" opens a free-text answer; Esc dismisses; Collapse folds
 * options into a 1-line bar on small screens.
 */
export function QuestionDock({ question, busy = false, onSubmit, onDismiss }: QuestionDockProps) {
  const baseId = useId();
  const hasBlockingOverlay = useHasBlockingOverlay(100);
  const [collapsed, setCollapsed] = useState(false);
  const [selected, setSelected] = useState<string[]>([]);
  const [otherOpen, setOtherOpen] = useState(false);
  const [otherText, setOtherText] = useState("");
  const otherInputRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    setCollapsed(false);
    setSelected([]);
    setOtherOpen(false);
    setOtherText("");
  }, [question]);

  useEffect(() => {
    if (otherOpen) {
      otherInputRef.current?.focus();
    }
  }, [otherOpen]);

  // Below the blocking-overlay threshold (100) so the dock never disables its own number keys.
  useEscapeLayer(!busy, onDismiss, 90);

  const submitSelection = useCallback(
    (ids: readonly string[], text: string) => {
      const answer = formatQuestionAnswer(question, ids, text);
      if (answer && !busy) {
        onSubmit(answer);
      }
    },
    [busy, onSubmit, question]
  );

  const chooseOption = useCallback(
    (optionId: string) => {
      if (busy) {
        return;
      }
      if (question.multiSelect) {
        setSelected((prev) =>
          prev.includes(optionId) ? prev.filter((id) => id !== optionId) : [...prev, optionId]
        );
        return;
      }
      submitSelection([optionId], "");
    },
    [busy, question.multiSelect, submitSelection]
  );

  // Number keys pick options, but never while collapsed or while the user is typing somewhere.
  useEffect(() => {
    if (busy || hasBlockingOverlay || collapsed) {
      return;
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) {
        return;
      }
      if (isEditableTarget(event.target) || !/^[1-9]$/.test(event.key)) {
        return;
      }
      const option = question.options[Number(event.key) - 1];
      if (option) {
        event.preventDefault();
        chooseOption(option.id);
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [busy, chooseOption, collapsed, hasBlockingOverlay, question.options]);

  const canSubmitMulti = selected.length > 0 || otherText.trim().length > 0;
  const optionCountLabel =
    selected.length > 0
      ? `${selected.length} selected`
      : `${question.options.length} ${question.options.length === 1 ? "option" : "options"}`;

  if (collapsed) {
    return (
      <section
        aria-label="Agent question"
        aria-describedby={`${baseId}-question`}
        className="flex items-center justify-between gap-2 rounded-2xl border border-zinc-700/80 bg-[#17171b] px-3 py-2 text-sm text-zinc-100 shadow-xl"
      >
        <button
          type="button"
          aria-expanded={false}
          aria-controls={`${baseId}-body`}
          onClick={() => setCollapsed(false)}
          className="flex min-h-10 min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-lg text-left transition hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400 sm:min-h-8"
        >
          <ChevronUpIcon className="h-4 w-4 shrink-0 text-sky-400" />
          <span
            id={`${baseId}-question`}
            className="min-w-0 flex-1 truncate text-[13px] font-semibold text-zinc-100"
          >
            {question.question}
          </span>
          <span className="shrink-0 rounded-full border border-zinc-700/80 bg-zinc-900 px-2 py-0.5 text-[11px] font-medium text-zinc-300">
            {optionCountLabel}
          </span>
          <span className="shrink-0 rounded-lg border border-zinc-700/80 bg-zinc-900 px-2 py-0.5 text-[11px] font-medium text-sky-300">
            Expand
          </span>
        </button>
        <button
          type="button"
          onClick={onDismiss}
          className="min-h-10 shrink-0 cursor-pointer rounded-lg px-2 py-1 text-[11px] text-zinc-500 transition hover:bg-zinc-800 hover:text-zinc-200 sm:min-h-8"
        >
          Dismiss <span className="hidden font-mono text-[10px] text-zinc-600 sm:inline">Esc</span>
        </button>
      </section>
    );
  }

  return (
    <section
      aria-label="Agent question"
      aria-describedby={`${baseId}-question`}
      className="flex max-h-[50dvh] flex-col gap-2 overflow-hidden rounded-2xl border border-zinc-700/80 bg-[#17171b] p-3 text-sm text-zinc-100 shadow-xl"
    >
      <div className="flex shrink-0 items-start justify-between gap-2">
        <p id={`${baseId}-question`} className="min-w-0 flex-1 text-[13px] font-semibold leading-snug text-zinc-50">
          {question.question}
        </p>
        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            aria-expanded={true}
            aria-controls={`${baseId}-body`}
            onClick={() => setCollapsed(true)}
            className="inline-flex min-h-9 cursor-pointer items-center gap-1 rounded-lg border border-zinc-800 bg-zinc-900/80 px-2 py-1 text-[11px] font-medium text-zinc-300 transition hover:border-zinc-600 hover:bg-zinc-800 hover:text-zinc-100 focus-visible:ring-2 focus-visible:ring-sky-400 sm:min-h-7"
          >
            <ChevronDownIcon className="h-3.5 w-3.5" />
            <span>Collapse</span>
          </button>
          <button
            type="button"
            onClick={onDismiss}
            className="min-h-9 shrink-0 cursor-pointer rounded-lg px-2 py-1 text-[11px] text-zinc-500 transition hover:bg-zinc-800 hover:text-zinc-200 sm:min-h-7"
          >
            Dismiss <span className="hidden font-mono text-[10px] text-zinc-600 sm:inline">Esc</span>
          </button>
        </div>
      </div>

      <div id={`${baseId}-body`} className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto">
        {question.source === "text" && (
          <p className="text-[10px] uppercase tracking-wider text-zinc-500">Detected options</p>
        )}

        <div
          role={question.multiSelect ? "group" : "listbox"}
          aria-label="Answer options"
          className="flex flex-col gap-1"
        >
          {question.options.map((option, idx) => {
            const isChecked = selected.includes(option.id);
            return (
              <button
                key={option.id}
                type="button"
                role={question.multiSelect ? "checkbox" : "option"}
                aria-checked={question.multiSelect ? isChecked : undefined}
                aria-selected={question.multiSelect ? undefined : false}
                disabled={busy}
                onClick={() => chooseOption(option.id)}
                className={`group flex min-h-11 w-full items-start gap-2.5 rounded-xl border px-3 py-2 text-left transition focus-visible:ring-2 focus-visible:ring-sky-400 disabled:opacity-60 ${
                  isChecked
                    ? "border-sky-500/70 bg-sky-500/10"
                    : "border-zinc-800 bg-[#111113] hover:border-zinc-600 hover:bg-zinc-900"
                }`}
              >
                <span
                  aria-hidden="true"
                  className={`mt-0.5 inline-flex h-5 min-w-5 shrink-0 items-center justify-center rounded border font-mono text-[10px] ${
                    isChecked
                      ? "border-sky-400 bg-sky-400 text-zinc-950"
                      : "border-zinc-700 bg-zinc-900 text-zinc-400 group-hover:text-zinc-200"
                  }`}
                >
                  {question.multiSelect && isChecked ? "✓" : idx < 9 ? idx + 1 : option.marker}
                </span>
                <span className="flex min-w-0 flex-col">
                  <span className="text-[13px] font-medium text-zinc-100">{option.label}</span>
                  {option.description && (
                    <span className="text-[11.5px] leading-snug text-zinc-400">
                      {option.description}
                    </span>
                  )}
                </span>
              </button>
            );
          })}

          {question.allowFreeText && !otherOpen && (
            <button
              type="button"
              disabled={busy}
              onClick={() => setOtherOpen(true)}
              className="flex min-h-11 w-full items-center gap-2.5 rounded-xl border border-dashed border-zinc-800 px-3 py-2 text-left text-[13px] text-zinc-400 transition hover:border-zinc-600 hover:text-zinc-200 focus-visible:ring-2 focus-visible:ring-sky-400"
            >
              <span aria-hidden="true" className="inline-flex h-5 min-w-5 items-center justify-center rounded border border-zinc-700 font-mono text-[10px]">
                …
              </span>
              Other…
            </button>
          )}
        </div>

        {otherOpen && (
          <div className="flex flex-col gap-1.5">
            <label htmlFor={`${baseId}-other`} className="text-[11px] text-zinc-400">
              Your answer
            </label>
            <textarea
              id={`${baseId}-other`}
              ref={otherInputRef}
              rows={2}
              value={otherText}
              disabled={busy}
              onChange={(event) => setOtherText(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.shiftKey) {
                  event.preventDefault();
                  submitSelection(question.multiSelect ? selected : [], otherText);
                }
              }}
              placeholder="Type a different answer…"
              className="w-full resize-none rounded-xl border border-zinc-700 bg-[#111113] px-3 py-2 text-base text-zinc-100 placeholder:text-zinc-500 focus:border-sky-500 focus:outline-none sm:text-sm"
            />
          </div>
        )}

        {(question.multiSelect || otherOpen) && (
          <div className="flex justify-end">
            <button
              type="button"
              disabled={busy || !canSubmitMulti}
              onClick={() => submitSelection(question.multiSelect ? selected : [], otherText)}
              className="min-h-9 rounded-lg bg-zinc-100 px-4 text-xs font-semibold text-zinc-950 transition hover:bg-white disabled:opacity-50"
            >
              Send answer
            </button>
          </div>
        )}
      </div>
    </section>
  );
}
