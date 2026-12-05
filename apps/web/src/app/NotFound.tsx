import { Compass } from "lucide-react";
import { t } from "../i18n/index.ts";
import { ButtonLink, EmptyState, Logo } from "../ui/index.ts";
import { Page } from "./shell/Page.tsx";

/** A page that does not exist. Inside the app when someone is signed in; on its own otherwise. */
export function NotFoundPage({ standalone = false }: { standalone?: boolean }) {
  const state = (
    <EmptyState
      icon={<Compass />}
      title={t("This page does not exist")}
      description={t(
        "The link may be mistyped, or what it pointed to has moved. Start again from Home, or search for what you need.",
      )}
      action={
        <ButtonLink variant="primary" to="/">
          {t("Go to Home")}
        </ButtonLink>
      }
      align={standalone ? "center" : "start"}
      headingLevel={1}
    />
  );
  if (!standalone) return <Page title={t("Page not found")}>{state}</Page>;
  return (
    <main className="app-standalone">
      <div className="app-standalone__inner">
        <Logo />
        {state}
      </div>
    </main>
  );
}
