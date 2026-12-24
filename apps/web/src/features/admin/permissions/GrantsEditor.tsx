import { ADMIN_GROUP_ID, type GroupSummary } from "@novi/core";
import { type ReactNode, useMemo, useState } from "react";
import { t } from "../../../i18n/index.ts";
import { tRich } from "../../../i18n/rich.tsx";
import { LoadMore, matches, useShownPart, useToast } from "../../../ui/index.ts";
import { SearchField } from "../people/PeoplePage.tsx";
import { DraftBar } from "./DraftBar.tsx";
import type { GrantDraft } from "./useGrantDraft.ts";

/** A group's name; one removed since is said to be so. */
export const groupNames = (groups: readonly GroupSummary[]) => (id: string) =>
  groups.find((group) => group.id === id)?.name ?? t("A removed group");

/**
 * A permissions page's groups, each with what it may do, searched by name
 * where they are many; and the changes not saved yet, saved or discarded
 * together.
 */
export function GrantsEditor<G>({
  draft,
  groups,
  label,
  subject,
  changes,
  said,
  source,
  findsAdministrators = false,
  children,
}: {
  draft: GrantDraft<G>;
  /** Every group; administrators, who may do everything, come last and hold no grants. */
  groups: readonly GroupSummary[];
  /** The list's name. */
  label: string;
  /** What is changed, for the words of leaving and of a conflict. */
  subject: string;
  /** The changes not saved yet, each a sentence. */
  changes: ReactNode[];
  /** The last change made, for whoever hears the page. */
  said: string;
  /** The choice of what the grants are on, before the search. */
  source?: ReactNode;
  /** Whether searching for administrators shows them. */
  findsAdministrators?: boolean;
  children: (group: GroupSummary) => ReactNode;
}) {
  const toast = useToast();
  const [search, setSearch] = useState("");
  const others = useMemo(() => groups.filter((group) => group.id !== ADMIN_GROUP_ID), [groups]);
  const found = useMemo(
    () => (search.trim() === "" ? others : others.filter((group) => matches(group.name, search))),
    [others, search],
  );
  const part = useShownPart(found);
  const searched = others.length > 8;
  return (
    <>
      {source !== undefined || searched ? (
        <div className="perm-toolbar">
          {source}
          {searched ? (
            <SearchField value={search} onChange={setSearch} label={t("Search groups")} />
          ) : null}
        </div>
      ) : null}
      <ul className="perm-list" aria-label={label}>
        {part.shown.map((group) => children(group))}
        {search.trim() === "" || (findsAdministrators && matches(t("Administrators"), search)) ? (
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
        subject={subject}
        onSave={async () => {
          await draft.save();
          toast({ tone: "success", title: t("Saved") });
        }}
        onDiscard={() => {
          const undo = draft.discard();
          toast({ title: t("Discarded"), action: { label: t("Undo"), onAction: undo } });
        }}
        onTakeTheirs={draft.takeTheirs}
        onKeepMine={draft.keepMine}
      />
    </>
  );
}
