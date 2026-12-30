import type { Expr, SourceAccess, TableAccess, TableSummary } from "@novi/core";
import type { ReactNode } from "react";
import { addressOf, keptRead, useTables } from "../../../api/index.ts";
import { useFunctions } from "../../../functions.tsx";
import { t } from "../../../i18n/index.ts";
import { tRich } from "../../../i18n/rich.tsx";
import { useReportZone } from "../../filters/index.ts";
import { policyText } from "./RowPolicy.tsx";
import { dataLevelWords, sqlWords } from "./words.ts";

/**
 * Row policies in words where versions of them stand side by side: every
 * value that is not in all of them is written out. `versions` are those
 * read together, each as its policies.
 */
interface Said {
  versions: readonly (readonly Expr[])[];
  /** What they are on, where known. */
  table: TableSummary | undefined;
}

/** A policy as a version of itself: none is one with no policies. */
export const versionOf = (policy: Expr | undefined): readonly Expr[] => (policy ? [policy] : []);

/** A policy's conditions, or one of them; of several policies, the rows of any. */
export function ConditionWords({
  policies,
  versions,
  table,
}: Said & { policies: readonly Expr[] }) {
  const functions = useFunctions();
  const timeZone = useReportZone(undefined);
  const [entry] = useTables(table ? [addressOf(table)] : []);
  const read = entry && keptRead(entry);
  const fields = read?.state === "shown" ? (read.data ?? undefined) : undefined;
  const texts = policies.map((policy) =>
    policyText(policy, fields, { functions, timeZone }, versions),
  );
  return texts.length > 1 ? texts.map((text) => `(${text})`).join(` ${t("or")} `) : texts[0];
}

/** The rows a policy leaves: "only rows where Region is EMEA", or all of them without one. */
export function PolicyWords({ policy, ...said }: Said & { policy: Expr | undefined }): ReactNode {
  if (policy === undefined) return t("every row");
  return tRich("only rows where {conditions}", {
    conditions: <ConditionWords policies={[policy]} {...said} />,
  });
}

/** What a change makes of a policy, under the line that says the change; `null` where there was, or is, no grant. */
export function PolicyChange({
  before,
  after,
  table,
}: {
  before: { policy: Expr | undefined } | null;
  after: { policy: Expr | undefined } | null;
  table: TableSummary | undefined;
}) {
  const said = {
    versions: [before, after].flatMap((each) => (each ? [versionOf(each.policy)] : [])),
    table,
  };
  return (
    <dl className="app-conflict__values">
      {before ? (
        <>
          <dt>{t("Before")}</dt>
          <dd>
            <PolicyWords policy={before.policy} {...said} />
          </dd>
        </>
      ) : null}
      {after ? (
        <>
          <dt>{t("After")}</dt>
          <dd>
            <PolicyWords policy={after.policy} {...said} />
          </dd>
        </>
      ) : null}
    </dl>
  );
}

/** What a group's people get of a place: "Support can build questions on every row of Customers". */
export function AccessWords({
  group,
  place,
  access: { level, rows },
  isTable,
  ...said
}: Said & { group: string; place: string; access: TableAccess; isTable: boolean }): ReactNode {
  const words = { group, level: dataLevelWords(level), place };
  if (level === "none" || !isTable) return t("{group} {level} on {place}", words);
  if (rows === "all") return t("{group} {level} on every row of {place}", words);
  return tRich("{group} {level} on {place}, only rows where {conditions}", {
    ...words,
    conditions: <ConditionWords policies={rows} {...said} />,
  });
}

/** What SQL a group's people get of a data source: "Support: Can write SQL on Shop.". */
export const sqlReachWords = (group: string, place: string, access: SourceAccess): string =>
  t("{group}: {access}", { group, access: sqlWords(access, place) });
