import type { CollectionNode, MovePreview } from "@novi/core";
import { collectionRoutes, publicLinkRoutes } from "@novi/core";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { type ReactNode, useEffect, useState } from "react";
import { apiQuery, useMe } from "../../api/index.ts";
import {
  type Conflict,
  lateLine,
  SavingDialog,
  useSayEnded,
  useSubmit,
} from "../../app/saving.tsx";
import { t } from "../../i18n/index.ts";
import {
  Button,
  Checkbox,
  DialogError,
  DialogFooter,
  Field,
  SkeletonText,
  TextField,
} from "../../ui/index.ts";
import { isShared, readersSentence } from "./audience.ts";
import { CollectionPicker, type PickedCollection } from "./CollectionPicker.tsx";
import { invalidateContent, withWhoCanChange } from "./dialogs.tsx";
import { collectionName, collectionParam } from "./items.tsx";
import { PublicLinks } from "./PublicLinks.tsx";
import { askMovePreview, losesWords, ThereLines, useMovePreview } from "./preview.tsx";

/** A question moved with a dashboard, at the revision the server's account read it at. */
export interface MovedAlong {
  id: string;
  revision: number;
}

export interface ShareDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  kind: "question" | "dashboard";
  /** Its id, for the server's account of who can open it where it is and where it would go. */
  id: string;
  name: string;
  /** The collection it is in now. */
  collectionId: string;
  /** Its address in the app, from the root: what Copy link copies. */
  path: string;
  /** Whether the person may move it (its `actions.move`). */
  canMove: boolean;
  /**
   * Moves it to `to`, with a dashboard's questions in `along` (to `to`
   * too), in one request. With `to` its own collection, moves only those.
   */
  move: (to: string, along: readonly MovedAlong[]) => Promise<unknown>;
  /** Someone else saved it first while it was being moved: the choice takes the dialog's place. */
  conflict?: Conflict | null;
}

/**
 * Share: who can open it now, and, where some of them cannot see its data,
 * who can, in one sentence; its link to copy; and, where only its owner
 * can open it, the act that changes that: moving it to a collection others
 * can open, chosen here. All of it is the server's account of a move
 * (`useMovePreview`): of where it is, and of where it would go, which says
 * whether the move may be made, who could see its data there, whose items
 * it is in, and for a dashboard its questions in someone's own items, each
 * offered checked only where it is the person's own and said to be lost
 * by its owner where they could not open the destination. They move with
 * it in the same request. Sharing never changes a grant. Where there is no
 * shared collection the person may add to, it says whom to ask.
 */
export function ShareDialog({
  open,
  onOpenChange,
  kind,
  id,
  name,
  collectionId,
  path,
  canMove,
  move: sendMove,
  conflict = null,
}: ShareDialogProps) {
  const me = useMe();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const say = useSayEnded();
  const move = useSubmit();
  const allowed = useQuery({
    ...apiQuery(publicLinkRoutes.allowed),
    enabled: open,
    staleTime: 0,
    retry: false,
  });
  // Where it went, until the page has read it there.
  const [movedTo, setMovedTo] = useState<string | null>(null);
  const here = movedTo ?? collectionId;
  const place = useQuery({
    ...apiQuery(collectionRoutes.get, { params: { id: here } }),
    enabled: open,
  });
  const tree = useQuery({ ...apiQuery(collectionRoutes.tree), enabled: open });
  const [target, setTarget] = useState<PickedCollection | null>(null);
  // The person's own choices of the questions to move along; the rest are as the server offers them.
  const [chosen, setChosen] = useState<ReadonlyMap<string, boolean>>(new Map());
  const [copied, setCopied] = useState<"copied" | "failed" | null>(null);
  const atHere = useMovePreview(kind, id, here, open);
  const atTarget = useMovePreview(kind, id, target?.id ?? null, open);

  useEffect(() => {
    if (open) {
      setTarget(null);
      setChosen(new Map());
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
  // The account whose questions are offered: where it would go, while only its owner can open it;
  // where it is, once shared, for its questions its readers cannot open.
  const account = shared ? atHere.account : target ? atTarget.account : undefined;
  const listed = account?.questions ?? [];
  const takes = (question: MovePreview["questions"][number]) =>
    question.allowed && (chosen.get(question.id) ?? question.offered);
  const along = listed.filter(takes).map(({ id, revision }) => ({ id, revision }));

  const send = (to: string) =>
    move.run(
      async () => {
        await sendMove(to, along);
        return to;
      },
      {
        settle: () => invalidateContent(queryClient),
        done: (where) => {
          // Another place is asked about as the dialog turns to it; the same one only when told to.
          if (where === here) askMovePreview(queryClient, { kind, id, to: where });
          setMovedTo(where);
          setTarget(null);
          setChosen(new Map());
        },
        left: (end) => {
          void invalidateContent(queryClient);
          // Share may be open again by now, with what was so before.
          askMovePreview(queryClient, { kind, id, to });
          say(
            {
              saved: () =>
                to === here
                  ? t("Moved the questions of “{name}”", { name })
                  : t("Moved “{name}”", { name }),
              open: (where) =>
                void navigate({ to: "/collection/$id", params: { id: collectionParam(where) } }),
              failed:
                to === here
                  ? t("Novi could not move the questions of “{name}”", { name })
                  : t("Novi could not move “{name}”", { name }),
            },
            end,
          );
        },
      },
    );

  // Who can open it where it is, with its data where some of them cannot see it; the
  // collection's audience alone where the server's account could not be read.
  // A later reading that fails takes nothing away: the review being written and an address shown
  // once are inside. The server decides each act by itself.
  const publicLinks = open && allowed.data?.allowed;
  const sentence =
    place.data === undefined || atHere.asking ? null : (
      <p className="app-share__who" role="status">
        {readersSentence(kind, place.data, atHere.account?.data ?? null, me)}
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
        <>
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
          <ThereLines kind={kind} known={atTarget} />
        </>
      );
      primary = (
        <Button
          variant="primary"
          disabled={!atTarget.account?.allowed}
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

  return (
    <SavingDialog
      open={open}
      onOpenChange={(next) => (next ? onOpenChange(true) : close())}
      title={t("Share “{name}”", { name })}
      conflict={conflict}
      held={move.busy}
      late={lateLine(move)}
      size="medium"
    >
      <div className="app-dialog-form">
        {publicLinks ? <h3>{t("Access in Novi")}</h3> : null}
        {sentence ?? <SkeletonText lines={1} />}
        {act}
        {listed.length > 0 ? (
          <fieldset className="app-share__along">
            <legend>
              {shared
                ? t("People who open it cannot see these questions:")
                : t("These questions on it can move with it:")}
            </legend>
            {listed.map((each) => (
              <Checkbox
                key={each.id}
                checked={takes(each)}
                disabled={!each.allowed}
                onCheckedChange={(checked) =>
                  setChosen((now) => new Map(now).set(each.id, checked))
                }
                description={
                  each.owner.id !== me.user.id && !each.ownerCanOpen
                    ? losesWords(each.owner)
                    : undefined
                }
              >
                {each.name}
              </Checkbox>
            ))}
          </fieldset>
        ) : null}
        <Field label={publicLinks ? t("Link for people with access") : t("Link")}>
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
        {publicLinks ? <PublicLinks key={id} target={{ kind, id }} /> : null}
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
