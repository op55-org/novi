import type { Question } from "@novi/core";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { useEditBase } from "../../app/saving.tsx";
import { t } from "../../i18n/index.ts";
import { InlineTextField, useToast } from "../../ui/index.ts";
import { invalidateContent } from "../collections/dialogs.tsx";
import type { KeptText, QuestionText } from "./draft.ts";

/**
 * How a change to one of a question's texts ended: saved, or someone else
 * saved first and the person took their version, whose text the field then
 * shows.
 */
export type TextSaved = "saved" | { theirs: string };

/** One of a question's texts as its field holds it; no description is empty text. */
export const textOf = (
  question: { name: string; description: string | null },
  part: QuestionText,
): string => (part === "name" ? question.name : (question.description ?? ""));

export interface QuestionTextProps {
  question: Question;
  /**
   * Sends a change of one text from revision `from`, in turn with the
   * page's other saves of the question (`useInTurn`), and resolves once it
   * is answered, or once the person chose when someone else saved first.
   */
  save: (part: QuestionText, text: string, from: number) => Promise<TextSaved>;
  /** A change submitted before the page was loaded again and not saved: it is sent again. */
  resumed?: KeptText | null | undefined;
  /**
   * The typed text was dropped, with Escape or by typing back what is
   * saved: a change that failed is given up with it.
   */
  onDrop?: () => void;
}

/**
 * One text of a saved question, changed in place by someone who may:
 * leaving the field saves; Escape puts the text back and saves nothing.
 * The change is sent from the revision shown when typing began, whatever
 * the page reads in the background since (`useEditBase`), so someone
 * else's save in between is asked about. One change at a time: while one
 * is on its way the field sends no other. A change that failed keeps what
 * was typed, says why under it, and offers Retry. When someone else saved
 * first, the page asks whose stays, and the change is on its way until the
 * person chooses. `onBegin` is called as something is typed, and `onEnd`
 * when an edit ended, whichever way: between the two the page keeps the
 * field, whatever it reads.
 */
function useQuestionText(
  part: QuestionText,
  { question, save, resumed, onDrop }: QuestionTextProps,
  said: string,
  { onBegin, onEnd }: { onBegin?: () => void; onEnd?: () => void } = {},
) {
  const queryClient = useQueryClient();
  const toast = useToast();
  const saved = textOf(question, part);
  const base = useEditBase(question.revision, resumed?.from);
  const [value, setValue] = useState(resumed?.text ?? saved);
  // A newer text read in the background is taken while the field holds the one before it.
  const shown = useRef(saved);
  useEffect(() => {
    const before = shown.current;
    shown.current = saved;
    setValue((typed) => (typed === before ? saved : typed));
  }, [saved]);

  const putBack = () => {
    base.end();
    setValue(saved);
    onEnd?.();
  };
  return {
    value,
    changed: value.trim() !== saved,
    onChange: (text: string) => {
      base.begin();
      setValue(text);
      onBegin?.();
      // At once: a reload does not leave the field first.
      if (text.trim() === saved) onDrop?.();
    },
    onSave: (text: string) => {
      const next = text.trim();
      if (next === saved || (part === "name" && next === "")) {
        putBack();
        onDrop?.();
        return;
      }
      return save(part, next, base.from()).then((ended) => {
        base.end();
        void invalidateContent(queryClient);
        if (ended === "saved") {
          toast({ title: said, tone: "success" });
          // What was sent is what the field shows, without the blanks around it.
          setValue((typed) => (typed.trim() === next ? next : typed));
        } else {
          shown.current = ended.theirs;
          setValue(ended.theirs);
        }
        onEnd?.();
      });
    },
    onDrop: () => {
      putBack();
      onDrop?.();
    },
    resend: resumed?.text,
  };
}

/**
 * A saved question's name: it reads as the page's title and is a text
 * field underneath, saved by Enter as well.
 */
export function TitleField(props: QuestionTextProps) {
  const field = useQuestionText("name", props, t("Renamed"));
  return (
    <InlineTextField
      {...field}
      wraps
      className="question-title__input"
      aria-label={t("Question name")}
      maxLength={255}
      frame={(input) => <h1 className="question-title">{input}</h1>}
    />
  );
}

/** About how many characters of a description fit a line at its full measure. */
const LINE_LENGTH = 75;

/** How many lines a description takes, for browsers that do not size a field by what it holds. */
const linesOf = (text: string): number =>
  text
    .split("\n")
    .reduce((lines, line) => lines + Math.max(1, Math.ceil(line.length / LINE_LENGTH)), 0);

/**
 * A saved question's description, under its title: it reads as text and is
 * edited where it is. Enter starts a line; Enter with Ctrl or ⌘ saves.
 * With `adding` the person asked to write one: the field takes focus.
 */
export function DescriptionField({
  adding,
  onBegin,
  onEnd,
  ...props
}: QuestionTextProps & {
  adding: boolean;
  /** Something was typed: the field is to stay until the edit ends, whatever is saved meanwhile. */
  onBegin: () => void;
  /** An edit ended: saved, dropped, or left as it was. */
  onEnd: () => void;
}) {
  const field = useQuestionText("description", props, t("Saved"), { onBegin, onEnd });
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!adding) return;
    // The menu it was asked from takes back any focus until it has closed, just after the choice.
    const frame = requestAnimationFrame(() => box.current?.querySelector("textarea")?.focus());
    return () => cancelAnimationFrame(frame);
  }, [adding]);
  return (
    <div ref={box}>
      <InlineTextField
        {...field}
        multiline
        rows={linesOf(field.value)}
        className="question-page__description question-page__description--field"
        aria-label={t("Question description")}
        placeholder={t("Description")}
      />
    </div>
  );
}
