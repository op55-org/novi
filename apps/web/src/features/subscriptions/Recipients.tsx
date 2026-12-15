import {
  type RouteResponse,
  subscriptionRoutes as routes,
  type SubscriptionSpec,
} from "@novi/core";
import { useInfiniteQuery } from "@tanstack/react-query";
import { useState } from "react";
import { apiKey, call, useMe } from "../../api/index.ts";
import { t } from "../../i18n/index.ts";
import { Button, Checkbox, DialogError, Field, TextField } from "../../ui/index.ts";

type Kind = "people" | "groups";
interface Props {
  spec: SubscriptionSpec;
  toggle: (kind: Kind, id: string, on: boolean) => void;
  others: boolean;
  definition?: RouteResponse<typeof routes.definition>;
}
/** Selected entries stay removable when a search changes or access goes away. */
export function Recipients(props: Props) {
  const [search, setSearch] = useState("");
  return (
    <>
      {props.others ? (
        <Field label={t("People and groups")}>
          <TextField
            type="search"
            placeholder={t("Start typing a name")}
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            maxLength={255}
          />
        </Field>
      ) : null}
      <div className="reports__people">
        {(["people", "groups"] as const).map((type) => (
          <Choices key={type} {...props} type={type} q={props.others ? search.trim() : ""} />
        ))}
      </div>
    </>
  );
}
function Choices({ spec, type, toggle, q, definition }: Props & { type: Kind; q: string }) {
  const me = useMe();
  const [added, setAdded] = useState(new Map<string, string>());
  const { item } = spec;
  const read = useInfiniteQuery({
    queryKey: [...apiKey(routes.choices), item, type, q],
    enabled: !!q,
    initialPageParam: null as string | null,
    queryFn: ({ pageParam, signal }) =>
      call(
        routes.choices,
        { body: { item, type, q, ...(pageParam ? { cursor: pageParam } : {}) } },
        { signal },
      ),
    getNextPageParam: (page) => page.nextCursor,
    gcTime: 0,
    staleTime: 0,
  });
  const chosen = spec[type];
  const others = (id: string) => type !== "people" || id !== me.user.id;
  const results = read.data?.pages.flatMap((p) => p.items).filter((p) => others(p.id)) ?? [];
  const names = new Map([
    ...added,
    ...(definition?.[type] ?? []).map((p) => [p.id, p.name] as const),
  ]);
  const selected = chosen.filter(others).map((id) => ({ id, name: names.get(id) }));
  return (
    <>
      {selected.map(({ id, name }) => (
        <Checkbox key={id} checked onCheckedChange={() => toggle(type, id, false)}>
          {name ?? (type === "people" ? t("Unavailable person") : t("Unavailable group"))}
          {type === "groups" && name ? t(" (group)") : ""}
        </Checkbox>
      ))}
      {read.isError ? (
        <>
          <DialogError error={read.error} />
          <Button size="compact" onClick={() => void read.refetch()}>
            {t("Retry")}
          </Button>
        </>
      ) : (
        results
          .filter((p) => !chosen.includes(p.id))
          .map(({ id, name }) => (
            <Checkbox
              key={id}
              checked={false}
              onCheckedChange={(on) => {
                setAdded(new Map(added).set(id, name));
                toggle(type, id, on);
              }}
            >
              {name}
              {type === "groups" ? t(" (group)") : ""}
            </Checkbox>
          ))
      )}
      {read.hasNextPage ? (
        <Button
          size="compact"
          loading={read.isFetchingNextPage}
          onClick={() => void read.fetchNextPage()}
        >
          {type === "people" ? t("More people") : t("More groups")}
        </Button>
      ) : null}
    </>
  );
}
