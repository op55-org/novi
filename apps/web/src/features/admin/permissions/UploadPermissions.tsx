import { datasourceRoutes, uploadRoutes } from "@novi/core";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { apiKey, apiQuery, call } from "../../../api/index.ts";
import { useSubmit } from "../../../app/saving.tsx";
import { t } from "../../../i18n/index.ts";
import {
  Button,
  ErrorState,
  errorMessage,
  Link,
  Loading,
  Notice,
  Popover,
  PopoverContent,
  PopoverTrigger,
  SkeletonText,
  Switch,
} from "../../../ui/index.ts";

/** File permissions apply to the installation, independently of the chosen data source. */
export function UploadPermissions() {
  const [open, setOpen] = useState(false);
  const client = useQueryClient();
  const options = apiQuery(uploadRoutes.permissions);
  const read = useQuery({ ...options, enabled: open, staleTime: 0 });
  const save = useSubmit();
  const label = t("Who can upload files");
  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        if (!save.busy) {
          setOpen(next);
          save.end();
        }
      }}
    >
      <PopoverTrigger asChild>
        <Button className="perm-upload-trigger">{label}</Button>
      </PopoverTrigger>
      <PopoverContent align="end" aria-label={label} className="perm-uploads">
        {read.isPending ? (
          <Loading>
            <SkeletonText />
          </Loading>
        ) : !read.data ? (
          <ErrorState
            title={t("Could not load permissions")}
            error={read.error}
            onRetry={() => void read.refetch()}
          />
        ) : (
          <>
            {read.data.groups.map((group) => (
              <Switch
                key={group.id}
                disabled={save.busy || read.isFetching}
                checked={read.data.allowed.includes(group.id)}
                onCheckedChange={(allowed) => {
                  if (!read.data) return;
                  const body = { groupId: group.id, allowed, revision: read.data.revision };
                  void save.run(({ signal }) => call(uploadRoutes.grant, { body }, { signal }), {
                    done: (answer) => {
                      client.setQueryData(options.queryKey, answer);
                      void client.invalidateQueries({ queryKey: apiKey(datasourceRoutes.list) });
                    },
                  });
                }}
              >
                {group.name}
              </Switch>
            ))}
            {read.data.source ? (
              <Link
                to="/admin/permissions"
                search={{ source: read.data.source }}
                onClick={() => setOpen(false)}
              >
                {t("Set who can see the rows")}
              </Link>
            ) : null}
            {save.error ? (
              <Notice
                role="alert"
                tone="danger"
                action={
                  <Button
                    onClick={() => {
                      save.end();
                      void read.refetch();
                    }}
                  >
                    {t("Reload")}
                  </Button>
                }
              >
                {errorMessage(save.error)}
              </Notice>
            ) : null}
          </>
        )}
      </PopoverContent>
    </Popover>
  );
}
