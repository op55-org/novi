import {
  type DataGrant,
  type DataGrantIndex,
  type DataScope,
  type decidingTables,
  type GrantChangeEffect,
  type GroupOverlap,
  grantChangeEffect,
  groupGrantAt,
} from "@novi/core";
import { createContext, type ReactNode, useContext } from "react";
import { joinNames } from "../../../i18n/format.ts";
import { t } from "../../../i18n/index.ts";
import { Button } from "../../../ui/index.ts";
import { dataKey } from "./draft.ts";
import { grantWords } from "./words.ts";

/**
 * What a change to a group's data grants does to its people, as `core`'s
 * `grantChangeEffect` works it out over the grants held with it,
 * said in a line where the change is confirmed and beside an exception
 * while it stands: where a wider grant in a group that holds the same
 * people gives as much, it changes nothing, and the line names that grant
 * and goes to it.
 */

/**
 * What the effect is worked out with: the grants held on the source, the
 * tables that tell them apart from each other and from those they replace,
 * and how groups' members overlap.
 */
export interface EffectContext {
  datasourceId: string;
  grants: DataGrantIndex;
  tables: ReturnType<typeof decidingTables>;
  overlaps: readonly GroupOverlap[];
  schemaOf: (tableId: string) => string | null;
  groupName: (id: string) => string;
  placeName: (scope: DataScope) => string;
}

/** The effect of what a group holds on one place, where it held `before`, if anything. */
export function effectOf(
  context: EffectContext,
  { groupId, scope }: Pick<DataGrant, "groupId" | "scope">,
  before: DataGrant | undefined,
): GrantChangeEffect {
  return grantChangeEffect(
    context.grants,
    { place: { groupId, scope, datasourceId: context.datasourceId }, before },
    context.tables,
    context.overlaps.find((each) => each.groupId === groupId),
  );
}

/** Closes the list of changes before saving, when a line in it goes to a grant on the page. */
export const ReviewContext = createContext<(() => void) | null>(null);

/** The element that holds a grant's control on the page, for going to it. */
export function grantTarget(grant: Pick<DataGrant, "groupId" | "scope">): string {
  return dataKey(grant);
}

/**
 * Goes to a grant's control on the page: once nothing covers the page,
 * scrolls it into view and focuses it.
 */
function goToGrant(target: string) {
  let frames = 0;
  const attempt = () => {
    frames += 1;
    const covered = document.querySelector('[role="dialog"], [role="alertdialog"]') !== null;
    const holder = document.querySelector<HTMLElement>(`[data-grant="${CSS.escape(target)}"]`);
    if ((covered || !holder) && frames < 120) {
      requestAnimationFrame(attempt);
      return;
    }
    const control = holder?.querySelector<HTMLElement>("button, select, input") ?? holder;
    control?.scrollIntoView({ block: "center" });
    control?.focus();
  };
  requestAnimationFrame(attempt);
}

/** The act that goes to the grant an effect names. */
function GoTo({ target, group }: { target: string; group: string }) {
  const close = useContext(ReviewContext);
  return (
    <Button
      size="compact"
      variant="quiet"
      onClick={() => {
        close?.();
        goToGrant(target);
      }}
    >
      {t("Go to {group}", { group })}
    </Button>
  );
}

/**
 * The line that says a change changes nothing, or nothing for some of the
 * group's people, naming the wider grant and going to it; null when it
 * changes something for everyone in the group, or (`own`) when the
 * group's own wider grant is why, which the caller says its own way.
 */
export function effectLine(
  context: EffectContext,
  effect: GrantChangeEffect,
  change: Pick<DataGrant, "groupId" | "scope">,
): ReactNode {
  if (effect.kind === "changes" || effect.kind === "own") return null;
  const group = context.groupName(change.groupId);
  const schema = change.scope.kind === "table" ? context.schemaOf(change.scope.tableId) : null;
  const wider = effect.kind === "nothing" ? effect.groupId : (effect.groupIds[0] ?? "");
  const deciding = groupGrantAt(context.grants, wider, context.datasourceId, change.scope, schema);
  const widerName = context.groupName(wider);
  const grantSentence = deciding
    ? t("{group} {level} on {place}", {
        group: widerName,
        level: grantWords(deciding),
        place: context.placeName(deciding.scope),
      })
    : widerName;
  const text =
    effect.kind === "nothing"
      ? t("Changes nothing for {group}: {grant}, and everyone in {group} is in {wider}.", {
          grant: grantSentence,
          group,
          wider: widerName,
        })
      : t("Changes nothing for people also in {groups}: {grant}.", {
          groups: joinNames(effect.groupIds.map(context.groupName)),
          grant: grantSentence,
        });
  return (
    <span className="perm-effect">
      <span>{text}</span>
      {deciding ? <GoTo target={grantTarget(deciding)} group={widerName} /> : null}
    </span>
  );
}

/**
 * A change as the list before saving says it, by one rule for every kind
 * of change another grant overrides. Where it changes nothing for anyone
 * in the group, the line leads with that and says no effect it will not
 * have: "Changes nothing for Sales: Everyone can build questions on Shop,
 * and everyone in Sales is in Everyone.", going to that grant; where the
 * group's own wider grants are why, it says so. Where it changes nothing
 * for some of them, what it does (`said`), then for whom it does not.
 * Otherwise what it does.
 */
export function changeLine(
  context: EffectContext,
  effect: GrantChangeEffect,
  change: Pick<DataGrant, "groupId" | "scope">,
  said: string,
): ReactNode {
  switch (effect.kind) {
    case "changes":
      return said;
    case "own":
      return t("Changes nothing for {group}: its wider grants give the same.", {
        group: context.groupName(change.groupId),
      });
    case "nothing":
      return effectLine(context, effect, change);
    case "some":
      return (
        <>
          {said} {effectLine(context, effect, change)}
        </>
      );
  }
}
