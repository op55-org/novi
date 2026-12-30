import { collectionRoutes, dashboardRoutes, questionRoutes } from "@novi/core";
import { useQuery } from "@tanstack/react-query";
import { useMatchRoute } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { apiQuery } from "../../api/index.ts";
import { CollectionCrumbLink, collectionIdFromParam } from "./items.tsx";

/**
 * The trail to a question or a dashboard: the collections above it, the
 * one it is in, then its name. Its name alone while it is in none, and
 * until its collection is read.
 */
export function useTrail(collectionId: string | null | undefined, name: string): ReactNode[] {
  const { data } = useQuery({
    ...apiQuery(collectionRoutes.get, { params: { id: collectionId ?? "" } }),
    enabled: collectionId != null,
  });
  if (collectionId == null || !data) return [name];
  return [
    ...[...data.path, data].map((step) => <CollectionCrumbLink key={step.id} step={step} />),
    name,
  ];
}

/**
 * The collection of what is on screen, for the sidebar to mark: the one
 * whose page it is, or the one the question or dashboard shown is in. Its
 * page reads the thing and its collection; this follows what they read.
 */
export function useCollectionOnScreen() {
  const matchRoute = useMatchRoute();
  const page = matchRoute({ to: "/collection/$id" });
  const question = matchRoute({ to: "/question/$id" });
  const dashboard = matchRoute({ to: "/dashboard/$id" });
  const idOf = (match: false | { id: string }) => ({ params: { id: match ? match.id : "" } });
  const read = { enabled: false } as const;
  const asked = useQuery({ ...apiQuery(questionRoutes.get, idOf(question)), ...read });
  const board = useQuery({ ...apiQuery(dashboardRoutes.get, idOf(dashboard)), ...read });
  const id = page
    ? collectionIdFromParam(page.id)
    : ((question ? asked.data : dashboard ? board.data : undefined)?.collectionId ?? null);
  const collection = useQuery({
    ...apiQuery(collectionRoutes.get, { params: { id: id ?? "" } }),
    ...read,
  });
  return {
    id,
    /** Whether it is the page itself, rather than what holds the thing on it. */
    isPage: page !== false,
    /** The collections above it, once its page has read it; the tree holds none in the trash. */
    path:
      collection.data?.id === id && !collection.data?.archived ? collection.data?.path : undefined,
  };
}
