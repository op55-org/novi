import { type Item, searchRoutes } from "@novi/core";
import { useNavigate } from "@tanstack/react-router";
import { LayoutDashboard, Plus, Search } from "lucide-react";
import { useEffect, useId, useMemo, useState } from "react";
import { useListParts, useMe } from "../../api/index.ts";
import { t } from "../../i18n/index.ts";
import {
  Button,
  Dialog,
  DialogFooter,
  ErrorState,
  LoadMore,
  SkeletonText,
  useListNavigation,
} from "../../ui/index.ts";
import { PAGE_KEYS } from "./filters.ts";
import { NewDashboardDialog } from "./NewDashboardDialog.tsx";

/**
 * "Add to dashboard" from a saved question: one of the dashboards the
 * person may edit (as the server says, `actions.edit`), searched by name,
 * or a new one. Choosing one opens it in its editor with the question on
 * a new card, wired to its filters; nothing changes until it is saved.
 */
export function AddToDashboardDialog({
  open,
  onOpenChange,
  questionId,
  collectionId,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  questionId: string;
  /** Where a new dashboard goes unless the person picks another collection. */
  collectionId: string | null;
}) {
  const navigate = useNavigate();
  const me = useMe();
  const [text, setText] = useState("");
  const [search, setSearch] = useState("");
  const [making, setMaking] = useState(false);
  const listId = useId();
  useEffect(() => {
    const timer = window.setTimeout(() => setSearch(text.trim()), 200);
    return () => window.clearTimeout(timer);
  }, [text]);
  useEffect(() => {
    if (!open) {
      setText("");
      setSearch("");
    }
  }, [open]);

  const found = useListParts(
    searchRoutes.search,
    { query: { ...(search === "" ? {} : { q: search }), type: "dashboard", limit: 50 } },
    (answer) => answer.items,
    { enabled: open },
  );
  const items = useMemo(
    () => found.items.filter((item) => item.type === "dashboard" && item.actions.edit),
    [found.items],
  );
  const choose = (dashboard: Pick<Item, "id">) => {
    onOpenChange(false);
    void navigate({
      to: "/dashboard/$id",
      params: { id: dashboard.id },
      search: { [PAGE_KEYS.add]: questionId },
    });
  };
  const nav = useListNavigation({
    items,
    onChoose: choose,
    optionId: (index) => `${listId}-${index}`,
  });

  return (
    <>
      <Dialog
        open={open && !making}
        onOpenChange={onOpenChange}
        title={t("Add to dashboard")}
        size="medium"
      >
        <div className="dash-picker">
          <div className="filter-values__search dash-picker__search">
            <Search aria-hidden />
            <input
              role="combobox"
              aria-label={t("Search dashboards")}
              placeholder={t("Search dashboards")}
              aria-controls={listId}
              aria-expanded
              aria-activedescendant={items.length > 0 ? `${listId}-${nav.active}` : undefined}
              value={text}
              autoFocus
              autoComplete="off"
              spellCheck={false}
              onChange={(event) => {
                setText(event.target.value);
                nav.setActive(0);
              }}
              onKeyDown={nav.onKeyDown}
            />
          </div>
          {found.isPending ? (
            <SkeletonText lines={4} />
          ) : (
            <div
              className="ui-listbox dash-picker__list"
              role="listbox"
              id={listId}
              aria-label={t("Dashboards you can edit")}
            >
              {items.map((item, index) => (
                // biome-ignore lint/a11y: an option the search field drives through aria-activedescendant.
                <div
                  key={item.id}
                  id={`${listId}-${index}`}
                  role="option"
                  aria-selected={index === nav.active}
                  className="ui-item dash-picker__row"
                  data-active={index === nav.active ? "true" : undefined}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => choose(item)}
                >
                  <span className="dash-picker__icon" aria-hidden>
                    <LayoutDashboard />
                  </span>
                  <span className="ui-item__label">{item.name}</span>
                </div>
              ))}
              <LoadMore
                hasMore={found.hasMore}
                onMore={found.loadMore}
                loading={found.loadingMore}
                failed={found.moreFailed}
              />
              {found.error && found.items.length === 0 ? (
                <ErrorState
                  size="small"
                  title={t("Novi could not load the dashboards")}
                  error={found.error}
                  onRetry={found.refetch}
                />
              ) : items.length === 0 && !found.hasMore ? (
                <p className="dash-picker__none">
                  {search === ""
                    ? t("No dashboards you can edit yet.")
                    : t("No dashboards you can edit match “{search}”.", { search })}
                </p>
              ) : null}
            </div>
          )}
        </div>
        <DialogFooter>
          <Button onClick={() => onOpenChange(false)}>{t("Cancel")}</Button>
          <Button icon={<Plus aria-hidden />} onClick={() => setMaking(true)}>
            {t("New dashboard")}
          </Button>
        </DialogFooter>
      </Dialog>
      <NewDashboardDialog
        open={open && making}
        onOpenChange={setMaking}
        collectionId={collectionId ?? me.user.personalCollectionId}
        onCreated={(dashboard) => {
          setMaking(false);
          choose(dashboard);
        }}
      />
    </>
  );
}
