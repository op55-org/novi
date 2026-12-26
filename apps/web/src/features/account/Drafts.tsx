import { type DraftSummary, draftRoutes, isNoviError } from "@novi/core";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { apiKey, call } from "../../api/index.ts";
import { useListParts } from "../../api/parts.ts";
import { useUnread } from "../../app/shell/Page.tsx";
import { formatDate } from "../../i18n/format.ts";
import { t } from "../../i18n/index.ts";
import { Button, ConfirmDialog, ErrorState, Link, LoadMore } from "../../ui/index.ts";

/**
 * The drafts agents saved for the person, newest first, beside their
 * tokens: each opens its draft, or is discarded after one confirmation.
 * Shown only while there is one: an agent at its bound sends the person
 * here.
 */
export function Drafts() {
  const queryClient = useQueryClient();
  const list = useListParts(draftRoutes.list, { query: {} }, (answer) => answer.drafts, {
    keep: true,
  });
  useUnread(list.unread);
  const [discarding, setDiscarding] = useState<DraftSummary | null>(null);
  if (list.isPending || (list.items.length === 0 && list.firstError === null)) return null;
  return (
    <section className="account__group" aria-label={t("Drafts from agents")}>
      {list.items.length === 0 ? (
        <ErrorState
          size="compact"
          align="start"
          title={t("Novi could not load your drafts from agents")}
          error={list.firstError}
          onRetry={list.refetch}
          retrying={list.refetching}
          headingLevel={2}
        />
      ) : (
        <ul className="account__tokens" aria-label={t("Drafts from agents")}>
          {list.items.map((draft) => (
            <li key={draft.id} className="account__token">
              <div className="account__token-text">
                <Link
                  className="account__token-name"
                  quiet
                  to="/drafts/$id"
                  params={{ id: draft.id }}
                >
                  {draft.name === "" ? t("Untitled draft") : draft.name}
                </Link>
                <span className="account__token-facts">{factsOf(draft).join(" · ")}</span>
              </div>
              <Button size="compact" onClick={() => setDiscarding(draft)}>
                {t("Discard")}
              </Button>
            </li>
          ))}
        </ul>
      )}
      <LoadMore boundary={list.boundary} />
      <ConfirmDialog
        open={discarding !== null}
        onOpenChange={(open) => (open ? null : setDiscarding(null))}
        tone="danger"
        title={t("Discard “{name}”?", { name: discarding?.name ?? "" })}
        description={t("Its link stops opening it.")}
        confirmLabel={t("Discard")}
        onConfirm={async () => {
          if (!discarding) return;
          try {
            await call(draftRoutes.discard, { params: { id: discarding.id } });
          } catch (caught) {
            // Expired or saved meanwhile: it is gone either way.
            if (!isNoviError(caught) || caught.code !== "not-found") throw caught;
          }
          await queryClient.invalidateQueries({ queryKey: apiKey(draftRoutes.list) });
        }}
      />
    </section>
  );
}

/** What a draft is, what it would replace, and when it was made and expires. */
function factsOf(draft: DraftSummary): string[] {
  const kind = draft.kind === "question" ? t("Question") : t("Dashboard");
  const replaces =
    draft.replaces === null
      ? t("New")
      : draft.replaces.name === null
        ? draft.kind === "question"
          ? t("Replaces a question you no longer see")
          : t("Replaces a dashboard you no longer see")
        : t("Replaces {name}", { name: draft.replaces.name });
  return [
    kind,
    replaces,
    t("Made {date}", { date: formatDate(draft.createdAt) }),
    t("Expires {date}", { date: formatDate(draft.expiresAt) }),
  ];
}
