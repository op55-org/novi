import { type Question, questionRoutes } from "@novi/core";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { type KeyboardEvent, useEffect, useState } from "react";
import { apiKey, call } from "../../api/index.ts";
import { t } from "../../i18n/index.ts";
import { useToast } from "../../ui/index.ts";
import { invalidateContent } from "../collections/dialogs.tsx";
import { saveFailure } from "./dialogs.tsx";

/**
 * A saved question's name, renamed in place by someone who may edit it:
 * it reads as the page's title and is a text field underneath. Enter or
 * leaving the field saves; Escape puts the name back.
 */
export function TitleField({ question }: { question: Question }) {
  const queryClient = useQueryClient();
  const toast = useToast();
  const [name, setName] = useState(question.name);
  useEffect(() => setName(question.name), [question.name]);

  const rename = useMutation({
    mutationFn: (next: string) =>
      call(questionRoutes.update, {
        params: { id: question.id },
        body: { revision: question.revision, name: next },
      }),
    onSuccess: async (saved) => {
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

  const commit = () => {
    const next = name.trim();
    if (next === "" || next === question.name) {
      setName(question.name);
      return;
    }
    rename.mutate(next);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Enter") {
      event.preventDefault();
      event.currentTarget.blur();
    } else if (event.key === "Escape") {
      setName(question.name);
      event.currentTarget.blur();
    }
  };

  return (
    <h1 className="question-title">
      <input
        className="question-title__input"
        aria-label={t("Question name")}
        value={name}
        maxLength={255}
        size={Math.max(8, Math.min(name.length + 1, 60))}
        disabled={rename.isPending}
        onChange={(event) => setName(event.target.value)}
        onBlur={commit}
        onKeyDown={onKeyDown}
      />
    </h1>
  );
}
