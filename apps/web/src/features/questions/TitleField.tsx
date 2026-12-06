import { type Question, questionRoutes } from "@novi/core";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { apiKey, call } from "../../api/index.ts";
import { t } from "../../i18n/index.ts";
import { InlineTextField, useToast } from "../../ui/index.ts";
import { invalidateContent } from "../collections/dialogs.tsx";
import { saveFailure } from "./dialogs.tsx";

/**
 * A saved question's name, renamed in place by someone who may edit it:
 * it reads as the page's title and is a text field underneath. Enter or
 * leaving the field saves; Escape puts the name back and saves nothing.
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
  useEffect(() => setName(question.name), [question.name]);

  // A rename changes the name alone, so it goes on top of the question as last read.
  const rename = useMutation({
    mutationFn: (next: { name: string; revision: number }) =>
      call(questionRoutes.update, {
        params: { id: question.id },
        body: { revision: next.revision, name: next.name },
      }),
    onSuccess: async (saved, sent) => {
      onRenamed?.(saved, sent.revision);
      queryClient.setQueryData(apiKey(questionRoutes.get, { params: { id: saved.id } }), saved);
      await invalidateContent(queryClient);
      toast({ title: t("Renamed"), tone: "success" });
    },
    onError: (error) => {
      setName(question.name);
      toast({
        title: t("Novi could not rename this question"),
        description: saveFailure(error),
        tone: "error",
      });
    },
  });

  const commit = (text: string) => {
    const next = text.trim();
    if (next === "" || next === question.name) {
      setName(question.name);
      return;
    }
    rename.mutate({ name: next, revision: question.revision });
  };

  return (
    <h1 className="question-title">
      <InlineTextField
        className="question-title__input"
        aria-label={t("Question name")}
        value={name}
        maxLength={255}
        readOnly={rename.isPending}
        aria-busy={rename.isPending || undefined}
        onChange={setName}
        onSave={commit}
        onDrop={() => setName(question.name)}
      />
    </h1>
  );
}
