import type { Expr } from "@novi/core";
import type { ReactNode, Ref } from "react";
import { t } from "../../../i18n/index.ts";
import { tRich } from "../../../i18n/rich.tsx";
import { RadioGroup, type RadioOption } from "../../../ui/index.ts";
import type { Clash, ClashingGrants, OfEach, Reach, Side } from "./merge.ts";
import type { GrantConflict } from "./useGrantDraft.ts";

/** How a permissions page says what its grants are on and what they give. */
export interface ClashWords<G> {
  /** What a grant decides: "What Support may do on Customers". */
  what: (grant: G) => string;
  /** The same of all these groups' grants on the page. */
  whole: (groupIds: readonly string[]) => string;
  /** Where a grant is: "Customers"; with whom it is given to, where that is not `groupId`. */
  place: (grant: G, groupId: string | undefined) => string;
  /** What a grant gives, beside the `versions` it is one of; `at` says where, for one that is not there. */
  gives: (grant: G | undefined, at: G, versions: readonly (G | undefined)[]) => ReactNode;
  /** Data alone: what a grant's row policy decides ("Rows of Support on Customers"), and what one leaves. */
  rows?: {
    of: (grant: G) => string;
    policy: (policy: Expr | undefined, at: G, versions: readonly (Expr | undefined)[]) => ReactNode;
    condition: (condition: Expr, at: G, versions: readonly (Expr | undefined)[]) => ReactNode;
  };
  /** Data alone: what a group's people get by one version, of their grants and Everyone's. */
  reach?: (reach: Reach, side: Side) => ReactNode;
}

/**
 * What two administrators changed to different things, each with both
 * versions, for the person to choose; `tried` marks those not chosen yet.
 */
export function Clashes<G extends { groupId: string }>({
  conflict: { clashes, choices, choose },
  words,
  tried,
  ref,
}: {
  conflict: GrantConflict<G>;
  words: ClashWords<G>;
  tried: boolean;
  ref: Ref<HTMLDivElement>;
}) {
  return (
    <div className="perm-clashes" ref={ref}>
      {clashes.map((clash) => {
        const choice = choices.get(clash.id) ?? null;
        return (
          <RadioGroup
            key={clash.id}
            {...askOf(clash, words)}
            value={choice}
            onValueChange={(side) => choose(clash.id, side as Side)}
            error={tried && choice === null ? t("Choose one.") : undefined}
          />
        );
      })}
    </div>
  );
}

function askOf<G extends { groupId: string }>(
  clash: Clash<G>,
  words: ClashWords<G>,
): { legend: string; help?: ReactNode; options: RadioOption[] } {
  switch (clash.kind) {
    case "grant":
    case "level":
      return {
        legend: words.what(clash.grant),
        options: sides({
          mine: words.gives(clash.mine, clash.grant, [clash.mine, clash.theirs]),
          theirs: words.gives(clash.theirs, clash.grant, [clash.mine, clash.theirs]),
        }),
      };
    case "policy":
      return {
        legend: words.rows?.of(clash.grant) ?? words.what(clash.grant),
        options: sides({
          mine: words.rows?.policy(clash.mine, clash.grant, [clash.mine, clash.theirs]),
          theirs: words.rows?.policy(clash.theirs, clash.grant, [clash.mine, clash.theirs]),
        }),
      };
    case "condition": {
      const versions = [clash.was, clash.mine, clash.theirs];
      const said = (condition: Expr | undefined) =>
        condition === undefined
          ? t("Removed")
          : words.rows?.condition(condition, clash.grant, versions);
      return {
        legend: words.rows?.of(clash.grant) ?? words.what(clash.grant),
        help: tRich("Before: {condition}", { condition: said(clash.was) }),
        options: sides({ mine: said(clash.mine), theirs: said(clash.theirs) }),
      };
    }
    case "together": {
      const said = (side: Side) => <Together clash={clash} side={side} words={words} />;
      return {
        legend: words.whole(clash.groupIds),
        help: t("Together, your changes give more than either of you did."),
        options: sides({ mine: said("mine"), theirs: said("theirs"), both: said("both") }),
      };
    }
  }
}

function sides(said: { mine: ReactNode; theirs: ReactNode; both?: ReactNode }): RadioOption[] {
  return [
    { value: "mine", label: t("Yours"), description: said.mine },
    { value: "theirs", label: t("Theirs"), description: said.theirs },
    ...(said.both === undefined
      ? []
      : [{ value: "both", label: t("Both together"), description: said.both }]),
  ];
}

/**
 * One version of what is chosen together: what people get by it, and the
 * grants that differ, each with where it is. Beside what people get, a grant
 * is named as the setting it is: another may take away some of what it gives.
 */
function Together<G extends { groupId: string }>({
  clash: { groupIds, grants, reach },
  side,
  words,
}: {
  clash: Extract<Clash<G>, { kind: "together" }>;
  side: Side;
  words: ClashWords<G>;
}) {
  // One group's own grants need no name, unless they stand beside Everyone's.
  const only = groupIds.length === 1 && reach.length === 0 ? groupIds[0] : undefined;
  return (
    <>
      {reach.map((each, at) => (
        <span key={at} className="perm-clashes__line perm-clashes__line--gets">
          {words.reach?.(each, side)}
        </span>
      ))}
      {grants.map(({ key, ...of }: ClashingGrants<G>) => {
        const at = of.mine ?? of.theirs ?? of.both;
        const versions: OfEach<G | undefined> = of;
        return at === undefined ? null : (
          <span key={key} className="perm-clashes__line">
            {tRich(
              reach.length === 0 || of[side] === undefined
                ? "{place}: {choice}"
                : "{place}: set to “{choice}”",
              {
                place: words.place(at, only),
                choice: words.gives(of[side], at, Object.values(versions)),
              },
            )}
          </span>
        );
      })}
    </>
  );
}
