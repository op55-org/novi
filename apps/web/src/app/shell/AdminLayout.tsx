import { Outlet } from "@tanstack/react-router";
import { useMe } from "../../api/index.ts";
import { t } from "../../i18n/index.ts";
import { ButtonLink, NoAccess } from "../../ui/index.ts";
import { Page } from "./Page.tsx";
import { canAdminister } from "./Sidebar.tsx";

/** Admin: its pages for those who may administer something; a clear refusal for everyone else. */
export function AdminLayout() {
  const me = useMe();
  if (!canAdminister(me)) {
    return (
      <Page title={t("Admin")}>
        <NoAccess
          what={t("administration")}
          who={t(
            "Only administrators can change data sources, people, permissions, and settings. Ask one if something needs changing.",
          )}
          action={
            <ButtonLink to="/" variant="primary">
              {t("Go to Home")}
            </ButtonLink>
          }
          headingLevel={1}
        />
      </Page>
    );
  }
  return <Outlet />;
}
