import type { Expr } from "@novi/core";
import type { ReactNode, Ref } from "react";
import { t } from "../../../i18n/index.ts";
import { tRich } from "../../../i18n/rich.tsx";
import { RadioGroup, type RadioOption } from "../../../ui/index.ts";
import type { Clash, ClashingGrants, Side } from "./merge.ts";
import type { GrantConflict } from "./useGrantDraft.ts";

/** How a permissions page says what its grants are on and what they give. */
export interface ClashWords<G> {
  /** What a grant decides: "What Support may do on Customers". */
  what: (grant: G) => string;
  /** The same of all a group's grants on the page. */
  whole: (groupId: string) => string;
  /** Where a grant is: "Customers". */
  place: (grant: G) => string;
  /** What a grant gives; `at` says where, for one that is not there. */
  gives: (grant: G | undefined, at: G) => ReactNode;
  /** Data alone: what a grant's row policy decides ("Rows of Support on Customers"), and what one leaves. */
  rows?: {
    of: (grant: G) => string;
    policy: (policy: Expr | undefined, at: G) => ReactNode;
    condition: (condition: Expr, at: G) => ReactNode;
  };
}

/**
 * What two administrators changed to different things, each with both
 * versions, for the person to choose; `tried` marks those not chosen yet.
 */
export function Clashes<G>({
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

function askOf<G>(
  clash: Clash<G>,
  words: ClashWords<G>,
): { legend: string; help?: ReactNode; options: RadioOption[] } {
  switch (clash.kind) {
    case "grant":
    case "level":
      return {
        legend: words.what(clash.grant),
        options: sides({
          mine: words.gives(clash.mine, clash.grant),
          theirs: words.gives(clash.theirs, clash.grant),
        }),
      };
    case "policy":
      return {
        legend: words.rows?.of(clash.grant) ?? words.what(clash.grant),
        options: sides({
          mine: words.rows?.policy(clash.mine, clash.grant),
          theirs: words.rows?.policy(clash.theirs, clash.grant),
        }),
      };
    case "condition": {
      const said = (condition: Expr | undefined) =>
        condition === undefined ? t("Removed") : words.rows?.condition(condition, clash.grant);
      return {
        legend: words.rows?.of(clash.grant) ?? words.what(clash.grant),
        help: tRich("Before: {condition}", { condition: said(clash.was) }),
        options: sides({ mine: said(clash.mine), theirs: said(clash.theirs) }),
      };
    }
    case "together": {
      const said = (side: Side) => <Grants grants={clash.grants} side={side} words={words} />;
      return {
        legend: words.whole(clash.groupId),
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

/** One version of a group's grants, those the versions differ in, each with where it is. */
function Grants<G>({
  grants,
  side,
  words,
}: {
  grants: readonly ClashingGrants<G>[];
  side: Side;
  words: ClashWords<G>;
}) {
  return grants.map((each) => {
    const at = each.mine ?? each.theirs ?? each.both;
    if (at === undefined) return null;
    return (
      <span key={each.key} className="perm-clashes__grant">
        {words.place(at)}: {words.gives(each[side], at)}
      </span>
    );
  });
}
