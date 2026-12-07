import "./placeholders.css";
import { useMe } from "../../api/index.ts";
import { adminAreas } from "../../app/shell/AdminSidebar.tsx";
import { Page } from "../../app/shell/Page.tsx";
import { t } from "../../i18n/index.ts";
import { Link, LinkList, LinkListItem, PageHeader } from "../../ui/index.ts";

/** Admin's first page: each area the person may administer. */
export function AdminHomePage() {
  const me = useMe();
  return (
    <Page title={t("Admin")}>
      <PageHeader title={t("Admin")} />
      <LinkList label={t("Admin")} className="placeholder__areas">
        {adminAreas(me)
          .filter((area) => area.shown)
          .map((area) => (
            <LinkListItem
              key={area.to}
              link={<Link to={area.to} quiet />}
              icon={area.icon}
              name={area.label}
            />
          ))}
      </LinkList>
    </Page>
  );
}
