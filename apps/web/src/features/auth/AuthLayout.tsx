import "./auth.css";
import { useQuery } from "@tanstack/react-query";
import { Outlet } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { authStatusQuery } from "../../api/index.ts";
import { Logo } from "../../ui/index.ts";

/** The frame of the pages before sign-in: the site's name over one card. */
export function AuthLayout() {
  return <Outlet />;
}

/** One page before sign-in: the brand, a card, and an optional line under it. */
export function AuthFrame({ children, foot }: { children: ReactNode; foot?: ReactNode }) {
  const status = useQuery({ ...authStatusQuery(), staleTime: 60_000, retry: false });
  return (
    <main className="auth">
      <div className="auth__column">
        <div className="auth__brand">
          <Logo name={status.data?.siteName ?? "Novi"} />
        </div>
        <div className="auth__card">{children}</div>
        {foot ? <p className="auth__foot">{foot}</p> : null}
      </div>
    </main>
  );
}

/** A problem with what was sent, above the button that sends it. */
export function AuthAlert({
  icon,
  tone = "error",
  children,
}: {
  icon: ReactNode;
  tone?: "error" | "info";
  children: ReactNode;
}) {
  return (
    <div className="auth__alert" data-tone={tone} role={tone === "error" ? "alert" : "status"}>
      {icon}
      <span>{children}</span>
    </div>
  );
}
