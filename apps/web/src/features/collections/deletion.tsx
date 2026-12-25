import { type CountedThings, type DeletionAccount, someUnseen } from "@novi/core";
import { locale, t } from "../../i18n/index.ts";
import { Button, Notice } from "../../ui/index.ts";
import type { Movable } from "./preview.tsx";

/**
 * What the server's account of a deletion for good says, in words: what
 * goes with the thing and what stands in its way. Every number and name is
 * the server's; what a person may not see is in a count and never named.
 */

const list = (items: readonly string[]) =>
  new Intl.ListFormat(locale(), { type: "conjunction" }).format(items);

/** Counted things by name, a name once, those not named as "3 more"; null when none may be named. */
function names(things: CountedThings): string | null {
  if (things.named.length === 0) return null;
  const more = things.count - things.named.length;
  return list([
    ...new Set(things.named.map((each) => each.name)),
    ...(more > 0 ? [t("{count} more", { count: more })] : []),
  ]);
}

/** A line about counted things, with their names after it where there are any. */
export function withNames(line: string, things: CountedThings): string {
  const named = names(things);
  return named === null ? line : t("{line}: {names}", { line, names: named });
}

/** How much a collection holds: "2 collections and 5 questions"; null for nothing. */
export function insideWords(inside: DeletionAccount["inside"]): string | null {
  const parts = [
    inside.collections > 0 ? t("{count} collections", { count: inside.collections }) : null,
    inside.dashboards > 0 ? t("{count} dashboards", { count: inside.dashboards }) : null,
    inside.questions > 0 ? t("{count} questions", { count: inside.questions }) : null,
  ].filter((part): part is string => part !== null);
  return parts.length === 0 ? null : list(parts);
}

/** What goes with a thing deleted for good, a line for each kind there is any of. */
export function goesWords(kind: Movable, account: DeletionAccount): string[] {
  const inside = insideWords(account.inside);
  const lines: (string | null)[] = [
    inside === null
      ? null
      : kind === "dashboard"
        ? t("The {count} questions saved on it", { count: account.inside.questions })
        : t("{things} in it", { things: inside }),
    account.dashboards.count > 0
      ? withNames(
          t("{cards} on {dashboards}", {
            cards: t("{count} cards", { count: account.cards }),
            dashboards:
              kind === "question"
                ? t("{count} dashboards", { count: account.dashboards.count })
                : t("{count} other dashboards", { count: account.dashboards.count }),
          }),
          account.dashboards,
        )
      : null,
    account.leftOff > 0
      ? t("{count} questions kept only for a dashboard's history", { count: account.leftOff })
      : null,
    account.subscriptions.count > 0
      ? withNames(
          t("{count} subscriptions", { count: account.subscriptions.count }),
          account.subscriptions,
        )
      : null,
    account.publicLinks.count > 0
      ? withNames(
          t("{count} public links", { count: account.publicLinks.count }),
          account.publicLinks,
        )
      : null,
    account.drafts.count > 0
      ? withNames(t("{count} drafts from agents", { count: account.drafts.count }), account.drafts)
      : null,
    account.tokens > 0
      ? t("{count} tokens for agents, limited to it", { count: account.tokens })
      : null,
    account.versions > 0 ? t("{count} versions in its history", { count: account.versions }) : null,
    account.results > 0 ? t("{count} kept results", { count: account.results }) : null,
  ];
  return lines.filter((line): line is string => line !== null);
}

/** Whether something that stays needs the thing, so that it cannot be deleted. */
export function isHeld(account: DeletionAccount): boolean {
  return account.heldBy.questions.count > 0 || account.heldBy.publicLinks.count > 0;
}

/**
 * What stands in the way of a deletion, and what to do about each; where
 * the person may not see all of it, who can.
 */
function heldWords(kind: Movable, account: DeletionAccount): string[] {
  const { questions, publicLinks } = account.heldBy;
  const { count } = questions;
  const links = { count: publicLinks.count };
  const built =
    kind === "question"
      ? someUnseen(questions)
        ? t("{count} questions are built on it", { count })
        : t("{count} questions are built on it. Change or delete them first", { count })
      : someUnseen(questions)
        ? t("{count} questions are built on what is in it", { count })
        : t("{count} questions are built on what is in it. Change or delete them first", { count });
  const linked = someUnseen(publicLinks)
    ? t("{count} public links to something else show it", links)
    : t("{count} public links to something else show it. Stop them first", links);
  return [
    ...(count > 0 ? [withNames(built, questions)] : []),
    ...(publicLinks.count > 0 ? [withNames(linked, publicLinks)] : []),
    ...(someUnseen(questions) || someUnseen(publicLinks)
      ? [t("An administrator can see what holds it.")]
      : []),
  ];
}

/** Lines of a deletion's account, under what they are. */
export function DeletionLines({ label, lines }: { label: string; lines: readonly string[] }) {
  if (lines.length === 0) return null;
  return (
    <div className="app-deletion">
      <p className="app-deletion__label">{label}</p>
      <ul className="app-deletion__lines" aria-label={label}>
        {lines.map((line) => (
          <li key={line}>{line}</li>
        ))}
      </ul>
    </div>
  );
}

/** Said when a thing and its account were read together and are of two revisions still. */
export function ApartNotice({ onReadAgain }: { onReadAgain: () => Promise<void> }) {
  return (
    <Notice
      role="status"
      title={t("It changed while this was read")}
      action={
        <Button size="compact" onClick={() => void onReadAgain()}>
          {t("Retry")}
        </Button>
      }
    />
  );
}

/** Why something cannot be deleted yet; nothing when nothing stands in its way. */
export function HeldNotice({ kind, account }: { kind: Movable; account: DeletionAccount }) {
  const lines = heldWords(kind, account);
  if (lines.length === 0) return null;
  return (
    <Notice role="status" title={t("It cannot be deleted yet")}>
      {lines.map((line) => (
        <span className="app-deletion__held" key={line}>
          {line}
        </span>
      ))}
    </Notice>
  );
}
