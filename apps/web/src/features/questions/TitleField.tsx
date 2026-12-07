import type { Question } from "@novi/core";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { t } from "../../i18n/index.ts";
import { InlineTextField, useToast } from "../../ui/index.ts";
import { invalidateContent } from "../collections/dialogs.tsx";

/**
 * How a rename ended: saved, or someone else saved first and the person
 * took their version, whose name the field then shows.
 */
export type Renamed = "renamed" | { theirs: string };

/**
 * A saved question's name, renamed in place by someone who may edit it:
 * it reads as the page's title and is a text field underneath. Enter or
 * leaving the field saves; Escape puts the name back and saves nothing.
 * One rename at a time: while one is on its way the field sends no other.
 * A rename that failed keeps what was typed, says why under it, and offers
 * Retry. When someone else saved first, the page asks whose stays, and
 * the rename is on its way until the person chooses.
 */
export function TitleField({
  question,
  rename,
}: {
  question: Question;
  /**
   * Sends a rename of the question as last read, in turn with the page's
   * other saves of it (`useInTurn`), and resolves once it is answered, or
   * once the person chose when someone else saved first.
   */
  rename: (name: string) => Promise<Renamed>;
}) {
  const queryClient = useQueryClient();
  const toast = useToast();
  const [name, setName] = useState(question.name);
  // A newer name read in the background is taken while the field holds the one before it.
  const shown = useRef(question.name);
  useEffect(() => {
    const before = shown.current;
    shown.current = question.name;
    setName((typed) => (typed === before ? question.name : typed));
  }, [question.name]);

  const commit = (text: string) => {
    const next = text.trim();
    if (next === "" || next === question.name) {
      setName(question.name);
      return;
    }
    return rename(next).then((renamed) => {
      void invalidateContent(queryClient);
      if (renamed === "renamed") toast({ title: t("Renamed"), tone: "success" });
      else {
        shown.current = renamed.theirs;
        setName(renamed.theirs);
      }
    });
  };

  return (
    <InlineTextField
      className="question-title__input"
      aria-label={t("Question name")}
      value={name}
      maxLength={255}
      onChange={setName}
      onSave={commit}
      onDrop={() => setName(question.name)}
      frame={(field) => <h1 className="question-title">{field}</h1>}
    />
  );
}
