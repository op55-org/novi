import { baseMapSchema, settingsRoutes } from "@novi/core";
import type { VizResources } from "@novi/viz";
import { useEffect, useState } from "react";
import { call } from "../api/index.ts";
import { VizResourcesContext } from "../features/visualization/registry.tsx";
import { createNoviApp, NoviApp } from "./create.tsx";

const app = createNoviApp();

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

/** The app this page runs. */
export function App() {
  const [resources, setResources] = useState(pageResources);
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
