import { ADMIN_GROUP_ID, type GroupSummary } from "@novi/core";
import { type ReactNode, useMemo, useState } from "react";
import { useLeaveSignal } from "../../../app/saving.tsx";
import { t } from "../../../i18n/index.ts";
import { tRich } from "../../../i18n/rich.tsx";
import { LoadMore, matches, useShownPart, useToast } from "../../../ui/index.ts";
import { SearchField } from "../people/PeoplePage.tsx";
import type { ClashWords } from "./Clashes.tsx";
import { DraftBar } from "./DraftBar.tsx";
import type { GrantChange } from "./draft.ts";
import { GoToContext, type GoToGrant, type WantedGrant, whenDrawn } from "./effects.tsx";
import { DraftHoldContext, type GrantDraft } from "./useGrantDraft.ts";

/** A group's name; one removed since is said to be so. */
export const groupNames = (groups: readonly GroupSummary[]) => (id: string) =>
  groups.find((group) => group.id === id)?.name ?? t("A removed group");

/**
 * A permissions page's groups, each with what it may do, searched by name
 * where they are many; and the changes not saved yet, saved or discarded
 * together.
 */
export function GrantsEditor<G extends { groupId: string }, R, N>({
  draft,
  groups,
  label,
  subject,
  changes,
  goneWords,
  words,
  said,
  source,
  children,
}: {
  draft: GrantDraft<G, R, N>;
  /** Every group; administrators, who may do everything, come last and hold no grants. */
  groups: readonly GroupSummary[];
  /** The list's name. */
  label: string;
  /** What is changed, for the words of leaving and of a conflict. */
  subject: string;
  /** The changes that can be saved, each a sentence. */
  changes: ReactNode[];
  /** A change for something that is gone, as a sentence, with what is gone. */
  goneWords: (change: GrantChange<G>) => string;
  /** How what both this person and another changed is said. */
  words: ClashWords<G>;
  /** The last change made, for whoever hears the page. */
  said: string;
  /** The choice of what the grants are on, before the search. */
  source?: ReactNode;
  /** One group; `wanted` is a grant to draw, given to its own group until it is drawn. */
  children: (group: GroupSummary, wanted: WantedGrant | null) => ReactNode;
}) {
  const toast = useToast();
  const leaving = useLeaveSignal();
  const [search, setSearch] = useState("");
  const others = useMemo(() => groups.filter((group) => group.id !== ADMIN_GROUP_ID), [groups]);
  const found = useMemo(
    () => (search.trim() === "" ? others : others.filter((group) => matches(group.name, search))),
    [others, search],
  );
  const part = useShownPart(found, search);
  const [wanted, setWanted] = useState<WantedGrant | null>(null);
  const goTo: GoToGrant = (next, { focus = true } = {}) => {
    const { groupId } = next;
    if (!part.shown.some((group) => group.id === groupId)) {
      // Its group is hidden by a search, or further down: found by its name.
      const name = others.find((group) => group.id === groupId)?.name ?? "";
      const named = others.filter((group) => matches(group.name, name));
      setSearch(name);
      part.reach(
        named.findIndex((group) => group.id === groupId),
        name,
      );
    }
    setWanted(next);
    whenDrawn(next.target, focus, () => setWanted((now) => (now === next ? null : now)));
  };
  const { hold, holding } = draft;
  const held = useMemo(() => ({ hold, holding }), [hold, holding]);
  const searched = others.length > 8;
  return (
    <GoToContext.Provider value={goTo}>
      {source !== undefined || searched ? (
        <div className="perm-toolbar">
          {source}
          {searched ? (
            <SearchField value={search} onChange={setSearch} label={t("Search groups")} />
          ) : null}
        </div>
      ) : null}
      <ul className="perm-list" aria-label={label}>
        <DraftHoldContext.Provider value={held}>
          {part.shown.map((group) => children(group, wanted?.groupId === group.id ? wanted : null))}
        </DraftHoldContext.Provider>
        {search.trim() === "" || matches(t("Administrators"), search) ? (
          <li className="perm-group">
            <p className="perm-sentence">
              {tRich("{group} can do everything", {
                group: (
                  <strong className="perm-group__name">{groupNames(groups)(ADMIN_GROUP_ID)}</strong>
                ),
              })}
            </p>
          </li>
        ) : null}
      </ul>
      <LoadMore hasMore={part.hasMore} onMore={part.more} />
      <p className="visually-hidden" aria-live="polite">
        {said}
      </p>
      <DraftBar
        changes={changes}
        gone={draft.gone.map(goneWords)}
        onDropGone={draft.dropGone}
        subject={subject}
        onSave={draft.save}
        onDiscard={() => {
          const undo = draft.discard();
          toast({
            title: t("Discarded"),
            action: { label: t("Undo"), onAction: undo, until: leaving() },
          });
        }}
        onConflict={draft.meet}
        conflict={draft.conflict}
        words={words}
      />
    </GoToContext.Provider>
  );
}
