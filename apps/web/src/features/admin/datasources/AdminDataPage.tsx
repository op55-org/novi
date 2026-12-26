import "./datasources.css";
import { t } from "../../../i18n/index.ts";
import { NoAccess } from "../../../ui/index.ts";
import { AdminScreen, type AdminScreenProps } from "../people/AdminScreen.tsx";

/**
 * A page of data administration, data sources and the data model, for
 * whoever may administer data sources.
 */
export function AdminDataPage(props: Omit<AdminScreenProps, "area">) {
  return <AdminScreen area="datasources" {...props} />;
}

/** The refusal shown to someone who may not administer data. */
export function DataNoAccess() {
  return <NoAccess what={t("data sources")} headingLevel={1} />;
}
