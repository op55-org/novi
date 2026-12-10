import { type CollectionAudience, type CollectionNode, collectionRoutes } from "@novi/core";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useEffect, useState } from "react";
import { apiQuery, useMe } from "../../api/index.ts";
import { type Conflict, SavingDialog, useSubmit } from "../../app/saving.tsx";
import { locale, t } from "../../i18n/index.ts";
import {
  Button,
  Checkbox,
  DialogError,
  DialogFooter,
  Field,
  SkeletonText,
  TextField,
} from "../../ui/index.ts";
import { audienceSubject, isShared } from "./audience.ts";
import { CollectionPicker, type PickedCollection } from "./CollectionPicker.tsx";
import { invalidateContent, withWhoCanChange } from "./dialogs.tsx";
import { collectionName } from "./items.tsx";

/** A question on a dashboard that the dashboard's readers could not open where it is. */
export interface LeftBehind {
  id: string;
  name: string;
  /** The revision it was read at, which moving it sends. */
  revision: number;
  /** Whether the person may move it, as the server says. */
  canMove: boolean;
}

export interface ShareDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  kind: "question" | "dashboard";
  name: string;
  /** The collection it is in now. */
  collectionId: string;
  /** Its address in the app, from the root: what Copy link copies. */
  path: string;
  /** Whether the person may move it (its `actions.move`). */
  canMove: boolean;
  /**
   * For a dashboard: its questions that people who can open what is in a
   * collection of audience `readers` could not open where they are; null
   * while that is being read.
   */
  leftBehind?: (readers: CollectionAudience) => readonly LeftBehind[] | null;
  /**
   * Moves it to `to`, the questions in `along` first (to `to` too), through
   * the routes Move uses. With `to` its own collection, moves only those.
   */
  move: (to: string, along: readonly LeftBehind[]) => Promise<unknown>;
  /** Someone else saved it first while it was being moved: the choice takes the dialog's place. */
  conflict?: Conflict | null;
}

/**
 * Share: who can open it now, in one sentence; its link to copy; and,
 * where only its owner can open it, the act that changes that: moving it
 * to a collection others can open, chosen here. A dashboard's questions
 * that its new readers could not open are named and move with it, in the
 * same act. Sharing never changes a grant: it moves things between
 * collections the person may add to, through the routes Move uses. Where
 * there is none, it says whom to ask.
 */
export function ShareDialog({
  open,
  onOpenChange,
  kind,
  name,
  collectionId,
  path,
  canMove,
  leftBehind,
  move: sendMove,
  conflict = null,
}: ShareDialogProps) {
  const me = useMe();
  const queryClient = useQueryClient();
  const move = useSubmit();
  // Where it went, until the page has read it there.
  const [movedTo, setMovedTo] = useState<string | null>(null);
  const here = movedTo ?? collectionId;
  const place = useQuery({
    ...apiQuery(collectionRoutes.get, { params: { id: here } }),
    enabled: open,
  });
  const tree = useQuery({ ...apiQuery(collectionRoutes.tree), enabled: open });
  const [target, setTarget] = useState<PickedCollection | null>(null);
  const [unchecked, setUnchecked] = useState<ReadonlySet<string>>(new Set());
  const [copied, setCopied] = useState<"copied" | "failed" | null>(null);

  useEffect(() => {
    if (open) {
      setTarget(null);
      setUnchecked(new Set());
      setCopied(null);
    } else setMovedTo(null);
  }, [open]);
  useEffect(() => {
    if (movedTo !== null && movedTo === collectionId) setMovedTo(null);
  }, [movedTo, collectionId]);

  const close = () => {
    move.end();
    onOpenChange(false);
  };

  const url = open ? linkTo(path) : "";
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(url);
      setCopied("copied");
    } catch {
      setCopied("failed");
    }
  };

  const audience = place.data?.audience;
  const shared = audience !== undefined && isShared(audience);
  // Who would read it: where it is, once shared; where it would go, while it is only its owner's.
  const readers = shared ? audience : target?.audience;
  const behind = readers && leftBehind ? leftBehind(readers) : [];
  const along = (behind ?? []).filter((each) => each.canMove && !unchecked.has(each.id));
  const stuck = (behind ?? []).filter((each) => !each.canMove);

  const send = (to: string) =>
    move.run(
      async () => {
        await sendMove(to, along);
        return to;
      },
      {
        settle: () => invalidateContent(queryClient),
        done: (where) => {
          setMovedTo(where);
          setTarget(null);
          setUnchecked(new Set());
        },
      },
    );

  const sentence =
    place.data === undefined ? null : (
      <p className="app-share__who" role="status">
        {kind === "dashboard"
          ? t("{who} can open this dashboard.", { who: audienceSubject(place.data, me) })
          : t("{who} can open this question.", { who: audienceSubject(place.data, me) })}
      </p>
    );

  let act: ReactNode = null;
  let primary: ReactNode = null;
  if (place.data !== undefined && !shared) {
    if (!canMove) {
      act = (
        <p className="app-share__line">
          {t("An administrator can move it where others can open it.")}
        </p>
      );
    } else if (tree.data !== undefined && !tree.data.canAddShared) {
      act = (
        <p className="app-share__line">
          {t("There is no shared collection you can add to. Ask an administrator.")}
        </p>
      );
    } else if (tree.data !== undefined) {
      act = (
        <Field label={t("Move it to")}>
          <CollectionPicker
            value={target?.id ?? null}
            onValueChange={(_id, picked) => setTarget(picked)}
            choosable={(node: CollectionNode) =>
              node.canEdit && node.id !== here && isShared(node.audience)
            }
            noneText={t("No shared collection you can add to.")}
          />
        </Field>
      );
      primary = (
        <Button
          variant="primary"
          disabled={target === null || behind === null}
          loading={move.busy}
          onClick={() => (target ? void send(target.id) : undefined)}
        >
          {t("Move")}
        </Button>
      );
    }
  } else if (shared && along.length > 0 && place.data) {
    primary = (
      <Button variant="primary" loading={move.busy} onClick={() => void send(here)}>
        {t("Move them to {collection}", { collection: collectionName(place.data, me) })}
      </Button>
    );
  }

  const listed = (behind ?? []).filter((each) => each.canMove);
  return (
    <SavingDialog
      open={open}
      onOpenChange={(next) => (next ? onOpenChange(true) : close())}
      title={t("Share “{name}”", { name })}
      conflict={conflict}
      held={move.busy}
      size="medium"
    >
      <div className="app-dialog-form">
        {sentence ?? <SkeletonText lines={1} />}
        {act}
        {listed.length > 0 && readers ? (
          <fieldset className="app-share__along">
            <legend>
              {shared
                ? t("People who open it cannot see these questions:")
                : t("These questions on it move with it:")}
            </legend>
            {listed.map((each) => (
              <Checkbox
                key={each.id}
                checked={!unchecked.has(each.id)}
                onCheckedChange={(checked) =>
                  setUnchecked((now) => {
                    const next = new Set(now);
                    if (checked) next.delete(each.id);
                    else next.add(each.id);
                    return next;
                  })
                }
              >
                {each.name}
              </Checkbox>
            ))}
          </fieldset>
        ) : null}
        {stuck.length > 0 && readers ? (
          <p className="app-share__line">
            {t("People who open it will not see {names}: you cannot move them.", {
              names: new Intl.ListFormat(locale(), { type: "conjunction" }).format(
                stuck.map((each) => `“${each.name}”`),
              ),
            })}
          </p>
        ) : null}
        <Field label={t("Link")}>
          <TextField
            readOnly
            value={url}
            onFocus={(event) => event.currentTarget.select()}
            spellCheck={false}
          />
        </Field>
        {copied === "failed" ? (
          <p className="app-share__line" role="alert">
            {t("Novi could not copy the link. Select it and copy it.")}
          </p>
        ) : null}
        <DialogError error={move.error ? withWhoCanChange(move.error) : null} />
        <DialogFooter>
          <Button disabled={move.busy} onClick={close}>
            {t("Done")}
          </Button>
          <Button
            variant={primary ? "secondary" : "primary"}
            disabled={move.busy}
            onClick={() => void copy()}
          >
            <span aria-live="polite">{copied === "copied" ? t("Copied") : t("Copy link")}</span>
          </Button>
          {primary}
        </DialogFooter>
      </div>
    </SavingDialog>
  );
}

/** The address of a page of the app, whole, as someone else would open it. */
function linkTo(path: string): string {
  try {
    return new URL(path, window.location.href).toString();
  } catch {
    return path;
  }
}
