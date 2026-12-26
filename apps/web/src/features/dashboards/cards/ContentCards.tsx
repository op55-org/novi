import { Link2, Pencil } from "lucide-react";
import { type FormEvent, memo, useEffect, useState } from "react";
import { t } from "../../../i18n/index.ts";
import {
  Button,
  Dialog,
  DialogFooter,
  Field,
  isSafeUrl,
  Markdown,
  SegmentedControl,
  TextArea,
  TextField,
} from "../../../ui/index.ts";
import { CardLink } from "../CardLink.tsx";
import { useDashboard } from "../context.ts";
import type {
  HeadingCard as HeadingData,
  LinkCard as LinkData,
  TextCard as TextData,
} from "../document.ts";
import { CardFrame, type CardFrameProps, cardEntries } from "./CardFrame.tsx";

/** Text, heading, and link cards: words people write, shown as text. */

interface ContentProps<C> extends Pick<CardFrameProps, "editing" | "onPlace"> {
  card: C;
}

/** Markdown, drawn through the design system's renderer; edited in place, with a preview. */
export const TextCard = memo(function TextCard({ card, editing, onPlace }: ContentProps<TextData>) {
  const dashboard = useDashboard();
  const { dispatch } = dashboard;
  const [writing, setWriting] = useState(card.text === "" || dashboard.writing.has(card.id));
  useEffect(() => {
    if (!writing) return;
    dashboard.writing.add(card.id);
    return () => void dashboard.writing.delete(card.id);
  }, [writing, card.id, dashboard.writing]);
  const [view, setView] = useState<"write" | "preview">("write");
  const open = editing && writing;
  const label = t("Text");
  return (
    <CardFrame
      card={card}
      label={label}
      editing={editing}
      onPlace={onPlace}
      menu={
        editing
          ? [
              {
                label: t("Edit text"),
                icon: <Pencil aria-hidden />,
                onSelect: () => setWriting(true),
              },
              ...cardEntries(dashboard, card.id),
            ]
          : []
      }
      actions={
        open ? (
          <>
            <SegmentedControl
              label={t("Text")}
              size="compact"
              value={view}
              onValueChange={(next) => setView(next === "preview" ? "preview" : "write")}
              options={[
                { value: "write", label: t("Write") },
                { value: "preview", label: t("Preview") },
              ]}
            />
            <Button size="compact" onClick={() => setWriting(false)}>
              {t("Done")}
            </Button>
          </>
        ) : null
      }
    >
      {open && view === "write" ? (
        <TextArea
          className="dash-card__text-field"
          aria-label={t("Text, in Markdown")}
          value={card.text}
          maxLength={20_000}
          autoFocus
          data-autofocus=""
          placeholder={t("**Bold**, _italic_, - lists, [links](https://…)")}
          onChange={(event) =>
            dispatch({
              type: "change-card",
              id: card.id,
              change: { kind: "text", text: event.target.value },
              merge: "typing",
            })
          }
        />
      ) : (
        <div className="dash-card__text">
          <Markdown text={card.text} />
        </div>
      )}
    </CardFrame>
  );
});

/** A heading between groups of cards; edited in place. */
export const HeadingCard = memo(function HeadingCard({
  card,
  editing,
  onPlace,
}: ContentProps<HeadingData>) {
  const dashboard = useDashboard();
  const { dispatch } = dashboard;
  return (
    <CardFrame
      card={card}
      label={card.text || t("Heading")}
      editing={editing}
      onPlace={onPlace}
      className="dash-card--heading"
      menu={editing ? cardEntries(dashboard, card.id) : []}
      headerContent={
        editing ? (
          <input
            className="dash-card__heading-field"
            aria-label={t("Heading")}
            placeholder={t("Heading")}
            value={card.text}
            maxLength={255}
            // A heading just added is empty: the page focuses this, so its words are typed at once.
            data-autofocus={card.text === "" ? "" : undefined}
            onChange={(event) =>
              dispatch({
                type: "change-card",
                id: card.id,
                change: { kind: "text", text: event.target.value },
                merge: "typing",
              })
            }
          />
        ) : (
          <h2 className="dash-card__heading">{card.text}</h2>
        )
      }
    />
  );
});

/** A link to another page: http, https, or mailto only; anything else is shown as text. */
export const LinkCard = memo(function LinkCard({ card, editing, onPlace }: ContentProps<LinkData>) {
  const dashboard = useDashboard();
  const { dispatch } = dashboard;
  const [changing, setChanging] = useState(false);
  const label = card.title || card.url;
  return (
    <>
      <CardFrame
        card={card}
        label={label}
        editing={editing}
        onPlace={onPlace}
        menu={
          editing
            ? [
                {
                  label: t("Edit link"),
                  icon: <Pencil aria-hidden />,
                  onSelect: () => setChanging(true),
                },
                ...cardEntries(dashboard, card.id),
              ]
            : []
        }
      >
        <div className="dash-card__link">
          <Link2 aria-hidden />
          <CardLink url={card.url} title={card.title} editing={editing} />
        </div>
      </CardFrame>
      {changing ? (
        <LinkDialog
          open
          onOpenChange={setChanging}
          initial={{ url: card.url, title: card.title ?? "" }}
          onSave={(next) =>
            dispatch({
              type: "change-card",
              id: card.id,
              change: { kind: "link", url: next.url, title: next.title || undefined },
            })
          }
        />
      ) : null}
    </>
  );
});

/** A link's address and the words shown for it. */
export function LinkDialog({
  open,
  onOpenChange,
  initial,
  onSave,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  initial: { url: string; title: string };
  onSave: (link: { url: string; title: string }) => void;
}) {
  const [url, setUrl] = useState(initial.url);
  const [title, setTitle] = useState(initial.title);
  const [tried, setTried] = useState(false);
  const valid = isSafeUrl(url.trim());
  const submit = (event: FormEvent) => {
    event.preventDefault();
    setTried(true);
    if (!valid) return;
    onSave({ url: url.trim(), title: title.trim() });
    onOpenChange(false);
  };
  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title={initial.url ? t("Edit link") : t("Add a link")}
    >
      <form className="app-dialog-form" onSubmit={submit} noValidate>
        <Field
          label={t("Address")}
          required
          error={
            tried && !valid
              ? t("Give an address starting with https://, http://, or mailto:")
              : undefined
          }
        >
          <TextField
            value={url}
            type="url"
            inputMode="url"
            placeholder="https://"
            autoFocus
            maxLength={2000}
            onChange={(event) => setUrl(event.target.value)}
          />
        </Field>
        <Field label={t("Text")} optional>
          <TextField
            value={title}
            maxLength={255}
            onChange={(event) => setTitle(event.target.value)}
          />
        </Field>
        <DialogFooter>
          <Button onClick={() => onOpenChange(false)}>{t("Cancel")}</Button>
          <Button type="submit" variant="primary">
            {initial.url ? t("Save link") : t("Add link")}
          </Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}
