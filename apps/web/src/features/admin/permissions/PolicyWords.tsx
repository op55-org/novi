import type { Expr, TableSummary } from "@novi/core";
import type { ReactNode } from "react";
import { addressOf, keptRead, useTables } from "../../../api/index.ts";
import { useFunctions } from "../../../functions.tsx";
import { t } from "../../../i18n/index.ts";
import { tRich } from "../../../i18n/rich.tsx";
import { useReportZone } from "../../filters/index.ts";
import { policyText } from "./RowPolicy.tsx";

/** A policy's conditions, or one of them, as `RowPolicy` says them; `table` is what it is on, where known. */
export function ConditionWords({
  policy,
  table,
}: {
  policy: Expr;
  table: TableSummary | undefined;
}): ReactNode {
  const functions = useFunctions();
  const timeZone = useReportZone(undefined);
  const [entry] = useTables(table ? [addressOf(table)] : []);
  const read = entry && keptRead(entry);
  const fields = read?.state === "shown" ? (read.data ?? undefined) : undefined;
  return policyText(policy, fields, { functions, timeZone });
}

/** The rows a policy leaves: "only rows where Region is EMEA", or all of them without one. */
export function PolicyWords({
  policy,
  table,
}: {
  policy: Expr | undefined;
  table: TableSummary | undefined;
}): ReactNode {
  if (policy === undefined) return t("every row");
  return tRich("only rows where {conditions}", {
    conditions: <ConditionWords policy={policy} table={table} />,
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
  return (
    <dl className="app-conflict__values">
      {before ? (
        <>
          <dt>{t("Before")}</dt>
          <dd>
            <PolicyWords policy={before.policy} table={table} />
          </dd>
        </>
      ) : null}
      {after ? (
        <>
          <dt>{t("After")}</dt>
          <dd>
            <PolicyWords policy={after.policy} table={table} />
          </dd>
        </>
      ) : null}
    </dl>
  );
}
