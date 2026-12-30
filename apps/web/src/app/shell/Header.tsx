import { Menu as MenuIcon, Search } from "lucide-react";
import { t } from "../../i18n/index.ts";
import { Button, IconButton, Kbd, shortcut } from "../../ui/index.ts";

export interface HeaderProps {
  /** Receives the element pages draw their breadcrumbs into. */
  crumbsRef: (element: HTMLElement | null) => void;
  onOpenMenu: () => void;
  onOpenSearch: () => void;
  /** In Admin, whose areas are in the sidebar: a phone's button says so. */
  admin: boolean;
}

/** Where you are (breadcrumbs) and search. On phones, the button that opens the sidebar. */
export function Header({ crumbsRef, onOpenMenu, onOpenSearch, admin }: HeaderProps) {
  return (
    <header className="app-header">
      {admin ? (
        <Button
          className="app-header__menu"
          variant="quiet"
          icon={<MenuIcon />}
          aria-label={t("Admin, open menu")}
          onClick={onOpenMenu}
        >
          {t("Admin")}
        </Button>
      ) : (
        <IconButton
          className="app-header__menu"
          label={t("Open menu")}
          icon={<MenuIcon />}
          onClick={onOpenMenu}
        />
      )}
      <div className="app-header__crumbs" ref={crumbsRef} />
      <button
        type="button"
        className="app-search"
        onClick={onOpenSearch}
        aria-keyshortcuts="Control+K Meta+K"
      >
        <Search aria-hidden />
        <span>{t("Search")}</span>
        <Kbd>{shortcut("K")}</Kbd>
      </button>
      <IconButton
        className="app-search-icon"
        label={t("Search")}
        icon={<Search />}
        onClick={onOpenSearch}
      />
    </header>
  );
}
