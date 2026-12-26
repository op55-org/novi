import type { LostRead } from "../../api/index.ts";
import { t } from "../../i18n/index.ts";
import { EmptyState, ErrorState, NoAccess } from "../../ui/index.ts";

export interface LostPageProps {
  lost: LostRead;
  /** The thing, as "You don't have access to …" ends. */
  what: string;
  /** The title when it does not exist or is hidden from them: which of the two is not said. */
  missing: string;
  /** The title when it could not be read. */
  failed: string;
}

/** What stands in a page's place when it has nothing to show (`keptRead`). */
export function LostPage({ lost, what, missing, failed }: LostPageProps) {
  if (lost.why === "forbidden") return <NoAccess what={what} headingLevel={1} />;
  if (lost.why === "not-found") {
    return (
      <EmptyState
        title={missing}
        description={t("It does not exist, or you do not have access to it.")}
        headingLevel={1}
      />
    );
  }
  return (
    <ErrorState
      title={failed}
      error={lost.error}
      onRetry={lost.retry}
      retrying={lost.retrying}
      headingLevel={1}
    />
  );
}
