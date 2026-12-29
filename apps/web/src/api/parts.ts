import {
  metadataRoutes,
  type RouteContract,
  type RouteInput,
  type RouteResponse,
} from "@novi/core";
import { useQueries, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { call } from "./api.ts";
import type { CallArgs } from "./client.ts";
import { allUnread, type ReadAgain, whyLost } from "./kept-read.ts";
import { apiKey } from "./queries.ts";
import { useTyping } from "./typing.ts";

const searchLimit = metadataRoutes.tableList.query?.shape.q.unwrap().maxLength;

/** The words a list can search for, bounded before they become a request or cache key. */
export function searchWords(text: string): string {
  return text
    .trim()
    .slice(0, searchLimit ?? undefined)
    .trimEnd();
}

interface ListOptions {
  enabled?: boolean;
  /** Text in the field now. Previous answers are withdrawn on the first keystroke. */
  search?: string;
  /**
   * What was read stays when reading it again fails, as a page does
   * (`keptRead`), and `unread` says so: for a list whose page shows it.
   * Without it, a part that fails is withdrawn with those after it.
   */
  keep?: boolean;
}

/** Only an explicit Retry may ask for a failed part. */
export interface PartBoundary {
  state: "ready" | "loading" | "failed";
  ask: () => void;
}

/** A first failure replaces an empty list. A later failure belongs to its boundary alone. */
export interface ListParts<T, Page = unknown> {
  /** The first answer carries any count the server gave for the whole list. */
  first: Page | undefined;
  items: T[];
  isPending: boolean;
  firstError: Error | null;
  boundary: PartBoundary | null;
  refetch: () => void;
  refetching: boolean;
  /** Parts kept on screen could not be read again. */
  unread: ReadAgain | undefined;
}

/** One list follows the same cursor and failure rules as each group of a picker. */
export function useListParts<R extends RouteContract, T>(
  contract: R,
  input: RouteInput<R>,
  itemsOf: (answer: RouteResponse<R>) => T[],
  options: ListOptions = {},
): ListParts<T, RouteResponse<R>> {
  const [list] = useListsParts(contract, [input], itemsOf, options);
  if (!list) throw new Error("A list needs one input.");
  return list;
}

/**
 * Each input starts one independent list. A part is cached by the list and
 * the cursor its predecessor returned. Only the continuous stretch of
 * successful answers from the start is shown, even during a refresh that
 * replaces some cursors. Retry reads just the part that failed.
 */
export function useListsParts<R extends RouteContract, T>(
  contract: R,
  inputs: readonly RouteInput<R>[],
  itemsOf: (answer: RouteResponse<R>) => T[],
  options: ListOptions = {},
): ListParts<T, RouteResponse<R>>[] {
  const client = useQueryClient();
  const words = searchWords(options.search ?? "");
  const inputFor = (input: RouteInput<R>, q: string) =>
    q ? { ...input, query: { ...(input.query ?? {}), q } } : input;
  const keyOf = (input: RouteInput<R>) => [...apiKey(contract, input), "part"];
  const answered = (before: string) =>
    inputs.every((input) => {
      const read = client.getQueryState([...keyOf(inputFor(input, before)), null]);
      if (read && read.fetchStatus !== "idle") return false;
      return read?.status === "success" || (before === "" && read?.status !== "error");
    });
  const typed = useTyping(words, answered, 200);
  const wantsAny = options.enabled ?? true;
  const enabled = typed && wantsAny;
  const [wanted, setWanted] = useState<ReadonlyMap<string, number>>(() => new Map());
  const plans = inputs.map((original) => {
    const input = inputFor(original, words);
    const key = keyOf(input);
    const id = JSON.stringify(key);
    const cursors: (string | null)[] = [null];
    const count = wanted.get(id) ?? 1;
    while (cursors.length < count) {
      const before = client.getQueryData<{ nextCursor: string | null }>([...key, cursors.at(-1)]);
      if (!before?.nextCursor) break;
      cursors.push(before.nextCursor);
    }
    return { input, key, id, cursors };
  });
  const results = useQueries({
    queries: plans.flatMap((plan) =>
      plan.cursors.map((cursor) => ({
        queryKey: [...plan.key, cursor],
        queryFn: ({ signal }: { signal: AbortSignal }) => {
          const query = { ...(plan.input.query ?? {}), ...(cursor === null ? {} : { cursor }) };
          return call(
            contract,
            ...([{ ...plan.input, query }, { signal }] as unknown as CallArgs<R>),
          ) as Promise<RouteResponse<R>>;
        },
        enabled,
        retry: false,
        refetchOnWindowFocus: (query: { state: { status: string } }) =>
          query.state.status !== "error",
        refetchOnReconnect: (query: { state: { status: string } }) =>
          query.state.status !== "error",
      })),
    ),
  });
  const want = (more: ReadonlyMap<string, number>) =>
    setWanted((current) => {
      const next = new Map<string, number>();
      for (const { id } of plans) {
        const count = more.get(id) ?? current.get(id);
        if (count !== undefined) next.set(id, count);
      }
      return next;
    });

  let offset = 0;
  const advance: [string, number][] = [];
  const lists = plans.map((plan): ListParts<T, RouteResponse<R>> => {
    const parts = results.slice(offset, offset + plan.cursors.length);
    offset += plan.cursors.length;
    // An answer kept from before is shown while its words wait to be asked for again.
    if (!wantsAny || (!typed && parts[0]?.status !== "success"))
      return {
        first: undefined,
        items: [],
        isPending: true,
        firstError: null,
        boundary: null,
        refetch: () => {},
        refetching: false,
        unread: undefined,
      };
    const answers: RouteResponse<R>[] = [];
    for (const part of parts) {
      if (part.data === undefined) break;
      if (part.isError && !(options.keep && whyLost(part.error) === undefined)) break;
      answers.push(part.data);
    }
    const items = answers.flatMap(itemsOf);
    const last = answers.at(-1);
    const hasMore =
      last !== undefined && (last as { nextCursor: string | null }).nextCursor !== null;
    const next = parts[answers.length];
    const pending = next?.isFetching ?? false;
    const error = next?.error ?? null;
    const ask = () => {
      if (pending) return;
      if (next) {
        if (next.isError) void next.refetch({ cancelRefetch: false });
      } else if (hasMore) want(new Map([[plan.id, answers.length + 1]]));
    };
    // Empty parts have no row to scroll past. Follow their cursors until one
    // has rows, the server ends the list, or the next read fails.
    if (enabled && last !== undefined && itemsOf(last).length === 0 && hasMore && !next) {
      advance.push([plan.id, answers.length + 1]);
    }
    return {
      first: answers[0],
      items,
      isPending: items.length === 0 && error === null && (answers.length === 0 || hasMore),
      firstError: items.length === 0 ? error : null,
      boundary:
        items.length === 0 || !hasMore
          ? null
          : { state: pending ? "loading" : error ? "failed" : "ready", ask },
      refetch: error
        ? ask
        : () => {
            for (const part of parts) void part.refetch({ cancelRefetch: false });
          },
      refetching: parts.some((part) => part.isFetching),
      unread: allUnread(
        ...parts.slice(0, answers.length).map((part) =>
          part.isError
            ? {
                retrying: part.isFetching,
                retry: () => void part.refetch({ cancelRefetch: false }),
              }
            : undefined,
        ),
      ),
    };
  });
  useEffect(() => {
    if (advance.length > 0) want(new Map(advance));
  }, [JSON.stringify(advance)]);
  return lists;
}

/** Keep the failure with the specific read that owns it, even during recovery. */
export function failedReads(
  reads: readonly (
    | {
        error: unknown;
        isFetching: boolean;
        refetch: (options: { cancelRefetch: false }) => unknown;
      }
    | undefined
  )[],
) {
  const failed = reads.filter((read) => read?.error);
  return {
    error: failed.find((read) => !read?.isFetching)?.error ?? null,
    retry: () => {
      for (const read of failed)
        if (read && !read.isFetching) void read.refetch({ cancelRefetch: false });
    },
  };
}
