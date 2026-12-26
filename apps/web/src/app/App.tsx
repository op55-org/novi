import { baseMapSchema, settingsRoutes, tileAddressIssues } from "@novi/core";
import type { VizResources } from "@novi/viz";
import { useEffect, useMemo, useState } from "react";
import { call } from "../api/index.ts";
import { VizResourcesContext } from "../features/visualization/registry.tsx";
import { NoviApp, type NoviAppInstance } from "./create.tsx";
import { useMediaQuery } from "./media.ts";
import { useThemePreference } from "./theme.ts";

/** Take the same snapshot the server used to make this document's image policy. */
function pageResources(): VizResources {
  const content = document.querySelector<HTMLMetaElement>('meta[name="novi-base-map"]')?.content;
  if (!content) return {};
  try {
    return { baseMap: baseMapSchema.parse(JSON.parse(decodeURIComponent(content))) };
  } catch {
    return {};
  }
}

/** The app this page runs, with what the page's document gave it. */
export function App({ app }: { app: NoviAppInstance }) {
  const [{ baseMap }, setResources] = useState(pageResources);
  const [preference] = useThemePreference();
  const dark = useMediaQuery("(prefers-color-scheme: dark)");
  const address = (preference === "system" ? dark : preference === "dark")
    ? (baseMap?.darkTiles ?? baseMap?.tiles)
    : baseMap?.tiles;
  // Only hand the active address to the renderer. It can follow a theme
  // change itself, before React has checked the other address or its failure.
  const resources = useMemo(() => {
    if (!baseMap || !address) return {};
    const { darkTiles: _dark, subdomains, ...shared } = baseMap;
    const source = {
      ...shared,
      tiles: address,
      ...(address.includes("{s}") ? { subdomains } : {}),
    };
    return {
      baseMap: source,
      baseMapBlocked: tileAddressIssues(source, [new URL(window.location.href)]).length > 0,
    };
  }, [baseMap, address]);
  useEffect(() => {
    // Only Vite serves a development page without the server's policy and snapshot.
    if (!import.meta.env.DEV) return;
    const controller = new AbortController();
    void call(settingsRoutes.baseMap, undefined, { signal: controller.signal }).then(
      setResources,
      () => {},
    );
    return () => controller.abort();
  }, []);
  return (
    <VizResourcesContext.Provider value={resources}>
      <NoviApp app={app} />
    </VizResourcesContext.Provider>
  );
}
