import {
  type DataGrant,
  type DataGrantIndex,
  type DataScope,
  type GrantChangeEffect,
  grantChangeEffect,
  groupGrantAt,
  type ListedOverlap,
  overlapOf,
  type PlacedTables,
  resolveGroupSourceAccess,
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
  tables: PlacedTables;
  overlaps: readonly ListedOverlap[];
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
    overlapOf(context.overlaps, groupId),
  );
}

/**
 * A grant in words, for "{group} {level} on {place}". Where its group has
 * grants inside the place too, it is said of the rest of it, and gives
 * writing SQL only while none of them takes that away.
 */
export function grantParts(
  { grants, schemaOf, placeName }: EffectContext,
  grant: DataGrant,
): { level: string; place: string } {
  const { groupId, datasourceId, scope: on } = grant;
  const isNarrowed = grants
    .ofGroup(groupId, datasourceId)
    .some(({ scope }) =>
      on.kind === "source"
        ? scope.kind !== "source"
        : on.kind === "schema" && scope.kind === "table" && schemaOf(scope.tableId) === on.schema,
    );
  const { loweredBy } = resolveGroupSourceAccess(grants, groupId, datasourceId);
  const place = placeName(on);
  return {
    level: grantWords(loweredBy.length > 0 ? { ...grant, native: false } : grant),
    place: isNarrowed ? t("the rest of {place}", { place }) : place,
  };
}

/** Closes the list of changes before saving, when a line in it goes to a grant on the page. */
export const ReviewContext = createContext<(() => void) | null>(null);

/** A grant asked for on the page: its group's list, and then the group's, draw it wherever it is in them. */
export interface WantedGrant {
  groupId: string;
  /** Its key, which the element that holds its control on the page has as `data-grant`. */
  target: string;
}

/** Has the page draw a grant, and goes to it unless told to leave the keyboard where it is. */
export type GoToGrant = (grant: WantedGrant, options?: { focus?: boolean }) => void;

/** How a line goes to a grant, given by the list that holds the page's groups. */
export const GoToContext = createContext<GoToGrant>(() => {});

/** A grant on data, for going to it. */
export function grantTarget(grant: Pick<DataGrant, "groupId" | "scope">): WantedGrant {
  return { groupId: grant.groupId, target: dataKey(grant) };
}

/**
 * Waits for a grant's control to be drawn with nothing covering the page,
 * then, to `focus` it, scrolls it into view and focuses it. `done` is
 * called either way, also when it never comes.
 */
export function whenDrawn(target: string, focus: boolean, done: () => void) {
  let frames = 0;
  const attempt = () => {
    frames += 1;
    const covered = document.querySelector('[role="dialog"], [role="alertdialog"]') !== null;
    const holder = document.querySelector<HTMLElement>(`[data-grant="${CSS.escape(target)}"]`);
    if ((covered || !holder) && frames < 120) {
      requestAnimationFrame(attempt);
      return;
    }
    done();
    if (!focus) return;
    // What covered the page gives the keyboard back a task after it goes: this comes after that.
    setTimeout(() => {
      const control = holder?.querySelector<HTMLElement>("button, select, input") ?? holder;
      control?.scrollIntoView({ block: "center" });
      control?.focus();
    }, 0);
  };
  requestAnimationFrame(attempt);
}

/** The act that goes to the grant an effect names. */
function GoTo({ grant, group }: { grant: DataGrant; group: string }) {
  const close = useContext(ReviewContext);
  const goTo = useContext(GoToContext);
  return (
    <Button
      size="compact"
      variant="quiet"
      onClick={() => {
        close?.();
        goTo(grantTarget(grant));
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
  const said = effectWords(context, effect, change);
  if (said === null) return null;
  return (
    <span className="perm-effect">
      <span>{said.text}</span>
      {said.deciding ? <GoTo grant={said.deciding} group={said.wider} /> : null}
    </span>
  );
}

/** What `effectLine` says, and the wider grant it names, with its group's name. */
export function effectWords(
  context: EffectContext,
  effect: GrantChangeEffect,
  change: Pick<DataGrant, "groupId" | "scope">,
): { text: string; deciding: DataGrant | undefined; wider: string } | null {
  if (effect.kind === "changes" || effect.kind === "own") return null;
  const group = context.groupName(change.groupId);
  const schema = change.scope.kind === "table" ? context.schemaOf(change.scope.tableId) : null;
  const wider = effect.kind === "nothing" ? effect.groupId : (effect.groupIds[0] ?? "");
  const deciding = groupGrantAt(context.grants, wider, context.datasourceId, change.scope, schema);
  const widerName = context.groupName(wider);
  const grantSentence = deciding
    ? t("{group} {level} on {place}", { group: widerName, ...grantParts(context, deciding) })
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
  return { text, deciding, wider: widerName };
}

/**
 * A change as the list before saving says it, by one rule for every kind
 * of change another grant overrides. Where it changes nothing for anyone
 * in the group, the line leads with that and says no effect it will not
 * have: "Changes nothing for Sales: Everyone can build questions on Shop,
 * and everyone in Sales is in Everyone.", going to that grant; where the
 * group's own wider grants are why, it says so. Where it changes nothing
 * for some of them, what it does (`said`), then for whom it does not.
 * Otherwise what it does. What a row policy was and becomes (`policy`)
 * follows what is said of the group.
 */
export function changeLine(
  context: EffectContext,
  effect: GrantChangeEffect,
  change: Pick<DataGrant, "groupId" | "scope">,
  said: string,
  policy: ReactNode,
): ReactNode {
  switch (effect.kind) {
    case "changes":
      return (
        <>
          {said}
          {policy}
        </>
      );
    case "own":
      return (
        <>
          {change.scope.kind === "source"
            ? t("Changes nothing for {group}.", { group: context.groupName(change.groupId) })
            : t("Changes nothing for {group}: its wider grants give the same.", {
                group: context.groupName(change.groupId),
              })}
          {policy}
        </>
      );
    case "nothing":
      return (
        <>
          {effectLine(context, effect, change)}
          {policy}
        </>
      );
    case "some":
      return (
        <>
          {said} {policy}
          {effectLine(context, effect, change)}
        </>
      );
  }
}
