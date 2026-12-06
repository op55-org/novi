import { isNoviError, NoviError, type Question, questionRoutes } from "@novi/core";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { apiKey, call } from "../../api/index.ts";
import { t } from "../../i18n/index.ts";
import { InlineTextField, useToast } from "../../ui/index.ts";
import { invalidateContent } from "../collections/dialogs.tsx";
import { takeChangedQuestion } from "./changes.ts";

/**
 * A saved question's name, renamed in place by someone who may edit it:
 * it reads as the page's title and is a text field underneath. Enter or
 * leaving the field saves; Escape puts the name back and saves nothing.
 * One rename at a time: while one is on its way the field sends no other.
 * A rename that failed keeps what was typed, says why under it, and offers
 * Retry, which goes on top of the question as read again.
 */
export function TitleField({
  question,
  onRenamed,
}: {
  question: Question;
  /** Renamed: the question as saved, and the revision the rename was sent with. */
  onRenamed?: (saved: Question, sent: number) => void;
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

  // A rename changes the name alone, so it goes on top of the question as last read.
  const rename = useMutation({
    mutationFn: (next: { name: string; revision: number }) =>
      call(questionRoutes.update, {
        params: { id: question.id },
        body: { revision: next.revision, name: next.name },
      }),
    onSuccess: async (answer, sent) => {
      const saved = takeChangedQuestion(queryClient, answer);
      if (saved) onRenamed?.(saved, sent.revision);
      await invalidateContent(queryClient);
      toast({ title: t("Renamed"), tone: "success" });
    },
  });

  const commit = (text: string) => {
    const next = text.trim();
    if (next === "" || next === question.name) {
      setName(question.name);
      return;
    }
    return rename.mutateAsync({ name: next, revision: question.revision }).catch((error) => {
      if (!(isNoviError(error) && error.code === "conflict")) throw error;
      // Someone saved it since it was read: read it again, so Retry goes on top of theirs.
      void queryClient.invalidateQueries({
        queryKey: apiKey(questionRoutes.get, { params: { id: question.id } }),
      });
      throw new NoviError("conflict", t("Someone else saved this question just now. Try again."));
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
