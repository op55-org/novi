import type { Tab } from "@novi/core";
import { newId } from "@novi/core";
import { ArrowLeft, ArrowRight, Ellipsis, Pencil, Plus, Trash2 } from "lucide-react";
import { type FormEvent, useState } from "react";
import { t } from "../../i18n/index.ts";
import {
  Button,
  Dialog,
  DialogFooter,
  Field,
  IconButton,
  Menu,
  RadioGroup,
  TextField,
} from "../../ui/index.ts";
import type { EditorAction } from "./editor.ts";

/**
 * The dashboard's tabs: one row of tabs above the cards, the current one in
 * the address. While editing, each tab has a menu to rename, move, or
 * remove it (asking where its cards go), and "Add a tab" ends the row.
 */
export function DashboardTabs({
  tabs,
  current,
  onSelect,
  editing,
  dispatch,
  cardCount,
}: {
  tabs: readonly Tab[];
  current: string | null;
  onSelect: (id: string) => void;
  editing: boolean;
  dispatch: (action: EditorAction) => void;
  /** How many cards each tab holds, for asking where they go when it is removed. */
  cardCount: (id: string) => number;
}) {
  const [renaming, setRenaming] = useState<Tab | null>(null);
  const [removing, setRemoving] = useState<Tab | null>(null);
  // Without tabs there is no row: "Add" offers the first one, so editing moves nothing.
  if (tabs.length === 0) return null;
  const addTab = () => onSelect(addTabTo(tabs, dispatch));

  return (
    <div className="dash-tabs">
      {
        <div className="dash-tabs__list" role="tablist" aria-label={t("Tabs")}>
          {tabs.map((tab, index) => (
            <div
              key={tab.id}
              className="dash-tabs__tab"
              data-current={tab.id === current ? "" : undefined}
            >
              <button
                type="button"
                role="tab"
                aria-selected={tab.id === current}
                tabIndex={tab.id === current ? 0 : -1}
                onClick={() => onSelect(tab.id)}
                onKeyDown={(event) => {
                  const step = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
                  if (step === 0) return;
                  event.preventDefault();
                  const next = tabs[(index + step + tabs.length) % tabs.length];
                  if (!next) return;
                  onSelect(next.id);
                  const buttons = event.currentTarget
                    .closest("[role=tablist]")
                    ?.querySelectorAll<HTMLElement>("[role=tab]");
                  buttons?.[(index + step + tabs.length) % tabs.length]?.focus();
                }}
              >
                {tab.name}
              </button>
              {editing ? (
                <Menu
                  trigger={
                    <IconButton
                      size="compact"
                      label={t("Options for {tab}", { tab: tab.name })}
                      icon={<Ellipsis />}
                    />
                  }
                  entries={[
                    {
                      label: t("Rename"),
                      icon: <Pencil aria-hidden />,
                      onSelect: () => setRenaming(tab),
                    },
                    {
                      label: t("Move left"),
                      icon: <ArrowLeft aria-hidden />,
                      disabled: index === 0,
                      onSelect: () => dispatch({ type: "move-tab", id: tab.id, to: index - 1 }),
                    },
                    {
                      label: t("Move right"),
                      icon: <ArrowRight aria-hidden />,
                      disabled: index === tabs.length - 1,
                      onSelect: () => dispatch({ type: "move-tab", id: tab.id, to: index + 1 }),
                    },
                    { kind: "separator" },
                    {
                      label: t("Remove"),
                      icon: <Trash2 aria-hidden />,
                      danger: true,
                      onSelect: () => {
                        if (cardCount(tab.id) === 0 || tabs.length === 1) {
                          dispatch({
                            type: "remove-tab",
                            id: tab.id,
                            destination: tabs.find((other) => other.id !== tab.id)?.id ?? null,
                          });
                        } else setRemoving(tab);
                      },
                    },
                  ]}
                />
              ) : null}
            </div>
          ))}
        </div>
      }
      {editing ? (
        <Button size="compact" variant="quiet" icon={<Plus aria-hidden />} onClick={addTab}>
          {t("Add a tab")}
        </Button>
      ) : null}
      {renaming ? (
        <RenameTab
          tab={renaming}
          onClose={() => setRenaming(null)}
          onRename={(name) => dispatch({ type: "rename-tab", id: renaming.id, name })}
        />
      ) : null}
      {removing ? (
        <RemoveTab
          tab={removing}
          others={tabs.filter((tab) => tab.id !== removing.id)}
          onClose={() => setRemoving(null)}
          onRemove={(destination) => {
            dispatch({ type: "remove-tab", id: removing.id, destination });
            if (current === removing.id && destination) onSelect(destination);
          }}
        />
      ) : null}
    </div>
  );
}

/** Adds a tab after the others (the first two, when there were none) and gives the new one's id. */
export function addTabTo(tabs: readonly Tab[], dispatch: (action: EditorAction) => void): string {
  const id = newId();
  dispatch({
    type: "add-tab",
    id,
    name: t("Tab {number}", { number: tabs.length === 0 ? 2 : tabs.length + 1 }),
    firstName: t("Tab {number}", { number: 1 }),
  });
  return id;
}

function RenameTab({
  tab,
  onClose,
  onRename,
}: {
  tab: Tab;
  onClose: () => void;
  onRename: (name: string) => void;
}) {
  const [name, setName] = useState(tab.name);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (name.trim() === "") return;
    onRename(name.trim());
    onClose();
  };
  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : onClose())} title={t("Rename tab")}>
      <form className="app-dialog-form" onSubmit={submit} noValidate>
        <Field label={t("Name")} error={name.trim() === "" ? t("A name is needed.") : undefined}>
          <TextField
            value={name}
            maxLength={255}
            autoFocus
            onChange={(event) => setName(event.target.value)}
          />
        </Field>
        <DialogFooter>
          <Button onClick={onClose}>{t("Cancel")}</Button>
          <Button type="submit" variant="primary">
            {t("Rename")}
          </Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}

const REMOVE_CARDS = "";

/** Removing a tab that holds cards: they go to another tab, or are removed with it. */
function RemoveTab({
  tab,
  others,
  onClose,
  onRemove,
}: {
  tab: Tab;
  others: readonly Tab[];
  onClose: () => void;
  onRemove: (destination: string | null) => void;
}) {
  const [destination, setDestination] = useState<string>(others[0]?.id ?? REMOVE_CARDS);
  return (
    <Dialog
      open
      onOpenChange={(open) => (open ? undefined : onClose())}
      title={t("Remove “{tab}”?", { tab: tab.name })}
    >
      <form
        className="app-dialog-form"
        onSubmit={(event) => {
          event.preventDefault();
          onRemove(destination === REMOVE_CARDS ? null : destination);
          onClose();
        }}
      >
        <RadioGroup
          legend={t("What is on it")}
          value={destination}
          onValueChange={setDestination}
          options={[
            ...others.map((other) => ({
              value: other.id,
              label: t("Move to {tab}", { tab: other.name }),
            })),
            { value: REMOVE_CARDS, label: t("Remove it with the tab") },
          ]}
        />
        <DialogFooter>
          <Button onClick={onClose}>{t("Cancel")}</Button>
          <Button type="submit" variant="danger">
            {t("Remove tab")}
          </Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}
