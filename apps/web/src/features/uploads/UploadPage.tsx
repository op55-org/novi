import "./upload.css";
import {
  datasourceRoutes,
  fileProblem,
  metadataRoutes,
  UPLOAD_PART_BYTES,
  type UploadedTable,
  type UploadStatus,
  uploadRoutes,
  uploadSize,
} from "@novi/core";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  apiKey,
  apiQuery,
  call,
  endSourceTables,
  keptRead,
  tablesKey,
  useMe,
} from "../../api/index.ts";
import { useSubmit } from "../../app/saving.tsx";
import { useShell } from "../../app/shell/context.ts";
import { Page, useUnread } from "../../app/shell/Page.tsx";
import { locale, t } from "../../i18n/index.ts";
import {
  Button,
  ButtonLink,
  ErrorState,
  errorMessage,
  Field,
  Link,
  ListFailure,
  Loading,
  Notice,
  PageHeader,
  SkeletonText,
  TextField,
} from "../../ui/index.ts";
import { newQuestionSearch } from "../questions/start.ts";
import { Impact, Preview, revisedImpact } from "./Preview.tsx";

type Mode = "replace" | "append" | "rename" | "remove";
function keep(key: string, id?: string) {
  try {
    if (id) sessionStorage.setItem(key, id);
    else sessionStorage.removeItem(key);
    // A new window inherits session storage, but not this navigation entry.
    history.replaceState({ ...history.state, noviUpload: id ?? null }, "");
  } catch {
    /* Progress remains available in this tab. */
  }
}
function kept(key: string) {
  try {
    return sessionStorage.getItem(key);
  } catch {
    return null;
  }
}

/** Upload and table actions share one page. Only the opaque reservation id survives a reload here. */
export function UploadPage() {
  const { table } = useSearch({ from: "/app/upload" });
  const me = useMe();
  const { uploadStart } = useShell();
  const storage = `upload.${me.user.id}.${table ?? "new"}`;
  return (
    <Work
      key={table ?? uploadStart}
      tableId={table}
      storage={storage}
      fresh={!table && uploadStart > 0}
    />
  );
}

function MyTables() {
  const me = useMe();
  const [after, setAfter] = useState<string>();
  const read = useQuery({
    ...apiQuery(uploadRoutes.mine, { query: after ? { after } : {} }),
    enabled: !me.isAdmin,
  });
  const mine = keptRead(read);
  useUnread(mine.unread);
  if (me.isAdmin) return null;
  if (mine.state === "lost")
    return (
      <ListFailure retrying={mine.retrying} onRetry={mine.retry}>
        {t("Your uploaded tables could not be loaded.")}
      </ListFailure>
    );
  if (!read.data?.tables.length && !after) return null;
  if (!read.data)
    return (
      <Loading>
        <SkeletonText />
      </Loading>
    );
  return (
    <details>
      <summary>{t("Manage my uploaded tables")}</summary>
      <ul>
        {read.data.tables.map((table) => (
          <li key={table.id}>
            <Link to="/upload" search={{ table: table.id }}>
              {table.name}
            </Link>
            {table.canQuery ? null : (
              <span>{t("You can manage this table but cannot ask questions about it.")}</span>
            )}
          </li>
        ))}
      </ul>
      {after ? <Button onClick={() => setAfter(undefined)}>{t("Newest")}</Button> : null}
      {read.data.next ? (
        <Button onClick={() => setAfter(read.data.next ?? undefined)}>{t("Older")}</Button>
      ) : null}
    </details>
  );
}

// A file picked again after a reload must have exactly the bytes already received.
async function matches(file: File, row: UploadStatus, signal: AbortSignal) {
  if (file.name !== row.fileName || file.size !== row.size) return false;
  for (const part of row.parts) {
    signal.throwIfAborted();
    const start = part * UPLOAD_PART_BYTES;
    const bytes = await file.slice(start, start + UPLOAD_PART_BYTES).arrayBuffer();
    const hash = await crypto.subtle.digest("SHA-256", bytes);
    if (
      row.hashes?.[part] !==
      Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, "0")).join("")
    )
      return false;
  }
  return true;
}

// Opening a tab can copy sessionStorage. Only the tab holding the lock
// may resume or discard that reservation. A reload releases its lock
// with the old document, leaving the id for the next document.
function claimDraft(id: string, resuming: boolean) {
  let release = () => {};
  const untilReleased = new Promise<void>((done) => {
    release = done;
  });
  const mine = new Promise<boolean | "unknown">((decide) => {
    if (!navigator.locks) {
      decide(!resuming || history.state?.noviUpload === id ? true : "unknown");
      return;
    }
    void navigator.locks
      .request(`novi.upload.${id}`, { ifAvailable: true }, (lock) => {
        decide(!!lock);
        if (lock) return untilReleased;
      })
      .catch(() => decide("unknown"));
  });
  return { mine, release };
}

function Work({
  tableId,
  storage,
  fresh,
}: {
  tableId: string | undefined;
  storage: string;
  fresh: boolean;
}) {
  const client = useQueryClient();
  const navigate = useNavigate();
  const send = useSubmit();
  const manage = useQuery({
    ...apiQuery(uploadRoutes.manage, { params: { id: tableId ?? "" } }),
    enabled: !!tableId,
  });
  const managed = keptRead(manage);
  const options = useQuery(apiQuery(uploadRoutes.options));
  const [draft, setDraft] = useState<{ table: UploadedTable; mode: Mode } | null>(null);
  const [name, setName] = useState("");
  const [row, setRow] = useState<UploadStatus | null>(null);
  const [resume, setResume] = useState(() => (fresh ? null : kept(storage)));
  const initial = useRef(resume);
  const [ownership, setOwnership] = useState<"ask" | "continue">();
  const [saved, setSaved] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [file, setFile] = useState<File | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const unconfirmed = useRef(resume);
  const owner = useRef<ReturnType<typeof claimDraft> | null>(null);
  const discard = useCallback(() => {
    const id = unconfirmed.current;
    unconfirmed.current = null;
    const claim = owner.current;
    owner.current = null;
    if (ownership !== "ask") keep(storage);
    if (!claim) return;
    void claim.mine.then(async (mine) => {
      if (mine === true && id) await call(uploadRoutes.discard, { params: { id } }).catch(() => {});
      claim.release();
    });
  }, [storage, ownership]);
  const mode = draft?.mode ?? row?.target?.mode;
  const table = draft?.table ?? manage.data;
  const title = table?.name ?? (row?.target ? row.name : t("Upload a file"));
  const [retry, setRetry] = useState(0);
  const remember = useCallback(
    (value: UploadStatus) => {
      unconfirmed.current = value.stage === "sending" || value.stage === "ready" ? value.id : null;
      if (unconfirmed.current) owner.current ??= claimDraft(value.id, false);
      else {
        owner.current?.release();
        owner.current = null;
      }
      keep(storage, value.id);
      setRow(value);
      setResume(null);
    },
    [storage],
  );
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    if (unconfirmed.current) owner.current ??= claimDraft(unconfirmed.current, true);
    return () => {
      mounted.current = false;
      // Strict Mode remounts effects in the same turn.
      queueMicrotask(() => {
        if (!mounted.current) discard();
      });
    };
  }, [discard]);
  const refresh = useCallback(
    async (source?: string) => {
      await Promise.all([
        client.invalidateQueries({ queryKey: apiKey(datasourceRoutes.list) }),
        client.invalidateQueries({ queryKey: apiKey(metadataRoutes.anyToAsk) }),
        client.invalidateQueries({ queryKey: apiKey(uploadRoutes.manage) }),
        client.invalidateQueries({ queryKey: apiKey(uploadRoutes.mine) }),
        source
          ? endSourceTables(client, source)
          : client.invalidateQueries({ queryKey: tablesKey() }),
        client.invalidateQueries({ queryKey: apiKey(metadataRoutes.tableList) }),
        client.invalidateQueries({ queryKey: apiKey(metadataRoutes.table) }),
      ]);
    },
    [client],
  );
  const poll = resume ?? (row?.stage === "reading" ? row.id : null);
  useEffect(() => {
    if (!poll) return;
    const stop = new AbortController();
    const { signal } = stop;
    let timer: ReturnType<typeof setTimeout>;
    const next = async () => {
      try {
        const mine = await owner.current?.mine;
        if (signal.aborted) return;
        if (mine === "unknown" && ownership !== "continue") {
          setOwnership("ask");
          return;
        }
        if (mine === false) {
          if (signal.aborted) return;
          discard();
          setResume(null);
          setProblem(
            t("This file is open in another tab. Continue there or choose a different file here."),
          );
          return;
        }
        if (signal.aborted) return;
        const answer = await call(uploadRoutes.status, { params: { id: poll } }, { signal });
        if (signal.aborted) return;
        remember(answer);
        if (answer.stage === "reading") timer = setTimeout(next, 600);
      } catch (error) {
        if (!signal.aborted) setProblem(errorMessage(error));
      }
    };
    void next();
    return () => {
      stop.abort();
      clearTimeout(timer);
    };
  }, [poll, remember, retry, discard, ownership]);
  useEffect(() => {
    if (row?.stage !== "done") return;
    keep(storage);
    let live = true;
    const table = row.table;
    void refresh(table?.source).then(() => {
      if (!live) return;
      if (table)
        void navigate({
          to: "/question/new",
          search: newQuestionSearch(table.source, { schema: null, name: table.name }),
          replace: true,
        });
      else if (!row.size) void navigate({ to: "/browse", replace: true });
      else {
        setSaved(
          row.error ??
            t("Table saved. Ask an administrator for permission to build questions on it."),
        );
        setDraft(null);
        setRow(null);
        setFile(null);
      }
    });
    return () => {
      live = false;
    };
  }, [row, refresh, navigate, storage]);
  function cancel() {
    send.end();
    discard();
    if (ownership === "ask") keep(storage);
    setOwnership(undefined);
    setResume(null);
    if (row?.stage === "failed" && tableId) void manage.refetch();
    setRow(null);
    setProblem(null);
    setFile(null);
    setDraft(null);
  }
  function choose(chosen: File, from?: UploadStatus) {
    if (send.busy || !options.data) return;
    const issue = fileProblem(chosen.name, chosen.size, options.data.fileBytes);
    setSaved(null);
    setProblem(issue);
    if (issue) return;

    const target =
      draft && (draft.mode === "append" || draft.mode === "replace")
        ? { id: draft.table.id, revision: draft.table.revision, mode: draft.mode }
        : undefined;
    void send.run(
      async ({ signal, current }) => {
        if (from && !file && !(await matches(chosen, from, signal))) {
          if (current())
            setProblem(t("Choose the same file to continue, or cancel to start again."));
          return null;
        }
        if (!current()) throw signal.reason;
        setFile(chosen);
        // Let the reservation answer even on leaving. Only its id lets
        // us release the slot. Parts and assembly still stop immediately.
        const started =
          from ??
          (await call(uploadRoutes.begin, {
            body: { size: chosen.size, fileName: chosen.name, ...(target ? { target } : {}) },
          }));
        if (!current()) {
          if (!from) await call(uploadRoutes.discard, { params: { id: started.id } });
          return null;
        }
        remember(started);
        const id = started.id;
        for (let start = 0; start < chosen.size; start += UPLOAD_PART_BYTES) {
          const part = start / UPLOAD_PART_BYTES;
          if (started.parts.includes(part)) continue;
          const sent = await call(
            uploadRoutes.part,
            { params: { id, part } },
            { part: chosen.slice(start, start + UPLOAD_PART_BYTES), signal },
          );
          if (!current()) throw signal.reason;
          setRow((last) =>
            last ? { ...last, received: sent.received, parts: [...last.parts, part] } : null,
          );
        }
        return call(uploadRoutes.finish, { params: { id } }, { signal });
      },
      {
        done: (answer) => {
          if (answer) remember(answer);
        },
      },
    );
  }
  const action = (mode: Mode, label: string) =>
    table ? (
      <Button
        variant={mode === "remove" ? "quiet" : "secondary"}
        onClick={() => {
          setSaved(null);
          setName(table.name);
          setDraft({ mode, table });
        }}
      >
        {label}
      </Button>
    ) : null;
  function management() {
    if (managed.state === "pending")
      return (
        <Loading>
          <SkeletonText />
        </Loading>
      );
    if (managed.state === "lost" || !table)
      return (
        <ErrorState
          title={t("This table is unavailable")}
          error={manage.error}
          onRetry={() => void manage.refetch()}
          retrying={manage.isRefetching}
        />
      );
    if (!draft)
      return (
        <div className="upload-controls">
          {action("replace", t("Replace rows"))}
          {action("append", t("Add rows"))}
          {action("rename", t("Rename table"))}
          {action("remove", t("Remove table"))}
        </div>
      );
    const params = { id: table.id };
    const revision = table.revision;
    const impact = revisedImpact(send.error) ?? table.impact;
    if (mode === "rename")
      return (
        <div className="upload-controls">
          <Field label={t("Table name")} error={send.error ? errorMessage(send.error) : null}>
            <TextField
              disabled={send.busy}
              value={name}
              onKeyDown={(e) => {
                if (e.key === "Escape") cancel();
              }}
              onChange={(e) => setName(e.target.value)}
            />
          </Field>
          <Button
            variant="primary"
            loading={send.busy}
            disabled={!name.trim() || name === table.name}
            onClick={() =>
              void send.run(
                ({ signal }) =>
                  call(uploadRoutes.rename, { params, body: { name, revision } }, { signal }),
                { settle: () => refresh(), done: cancel },
              )
            }
          >
            {t("Rename table")}
          </Button>
        </div>
      );
    return (
      <>
        <Impact impact={impact} />
        <p>
          {t(
            "Remove this table and its files? Questions using it will stop working, even if you upload another table with the same name.",
          )}
        </p>
        <div>
          <Button
            variant="danger"
            loading={send.busy}
            onClick={() =>
              void send.run(
                ({ signal }) =>
                  call(uploadRoutes.remove, { params, body: { revision, impact } }, { signal }),
                { done: remember },
              )
            }
          >
            {t("Remove table")}
          </Button>
        </div>
      </>
    );
  }
  const picking = !row && !resume && (!tableId || mode === "replace" || mode === "append");
  return (
    <Page title={title} unread={managed.unread}>
      <PageHeader
        title={title}
        description={row?.fileName || undefined}
        actions={
          ownership !== "ask" &&
          (draft || row || resume) &&
          row?.stage !== "reading" &&
          row?.stage !== "done" ? (
            <Button variant="quiet" onClick={cancel}>
              {t("Cancel")}
            </Button>
          ) : (
            <ButtonLink variant="quiet" to="/browse">
              {t("Browse data")}
            </ButtonLink>
          )
        }
      />
      <div className="upload-page">
        {saved ? <Notice tone="success">{saved}</Notice> : null}
        {problem ? (
          <Notice
            tone="danger"
            role="alert"
            action={
              poll ? (
                <Button
                  onClick={() => {
                    setProblem(null);
                    setRetry((n) => n + 1);
                  }}
                >
                  {t("Retry")}
                </Button>
              ) : null
            }
          >
            {problem}
          </Notice>
        ) : null}
        {send.error && mode !== "rename" ? (
          <Notice
            tone="danger"
            role="alert"
            action={
              file ? (
                <Button loading={send.busy} onClick={() => choose(file, row ?? undefined)}>
                  {t("Retry")}
                </Button>
              ) : null
            }
          >
            {errorMessage(send.error)}
          </Notice>
        ) : null}
        {resume && ownership === "ask" ? (
          <div className="upload-controls">
            <p>{t("This file may be open in another tab.")}</p>
            <Button variant="primary" onClick={() => setOwnership("continue")}>
              {t("Continue with this file")}
            </Button>
            <Button onClick={cancel}>{t("Leave in the other tab")}</Button>
          </div>
        ) : resume ? (
          <Loading>
            <SkeletonText />
          </Loading>
        ) : row?.stage === "ready" ? (
          <Preview key={row.id} upload={row} accepted={remember} />
        ) : row?.stage === "sending" || row?.stage === "reading" ? (
          <>
            <p role="status">
              {row.stage === "sending"
                ? t("{received} of {size} bytes received", {
                    received: row.received.toLocaleString(locale()),
                    size: row.size.toLocaleString(locale()),
                  })
                : row.rows === 1
                  ? t("1 row read")
                  : t("{rows} rows read", { rows: row.rows.toLocaleString(locale()) })}
            </p>
            {row.stage === "sending" ? (
              <progress aria-label={t("Bytes received")} value={row.received} max={row.size} />
            ) : null}
            {row.stage === "sending" && !file && initial.current ? (
              globalThis.crypto?.subtle ? (
                <>
                  <input
                    type="file"
                    hidden
                    ref={input}
                    aria-label={t("Same file")}
                    onChange={(e) => {
                      const picked = e.target.files?.[0];
                      if (picked) choose(picked, row);
                      e.target.value = "";
                    }}
                  />
                  <div>
                    <Button
                      disabled={!options.data}
                      loading={send.busy}
                      onClick={() => input.current?.click()}
                    >
                      {t("Choose the same file to continue")}
                    </Button>
                  </div>
                </>
              ) : (
                <Notice action={<Button onClick={cancel}>{t("Choose again")}</Button>}>
                  {t("Choose the file again to restart this upload.")}
                </Notice>
              )
            ) : null}
          </>
        ) : row?.stage === "failed" ? (
          <>
            <Notice tone="danger" role="alert">
              {row.error}
            </Notice>
            {row.impact ? <Impact impact={row.impact} /> : null}
          </>
        ) : row?.stage === "done" ? (
          <Loading>
            <SkeletonText />
          </Loading>
        ) : picking ? (
          options.isPending ? (
            <Loading>
              <SkeletonText />
            </Loading>
          ) : !options.data ? (
            <ErrorState
              title={t("Could not load upload limits")}
              error={options.error}
              onRetry={() => void options.refetch()}
            />
          ) : !options.data.allowed ? (
            <Notice>{t("Ask an administrator to allow your group to upload files.")}</Notice>
          ) : (
            <>
              <input
                hidden
                type="file"
                ref={input}
                aria-label={t("Delimited text file")}
                onChange={(e) => {
                  const picked = e.target.files?.[0];
                  if (picked) choose(picked);
                  e.target.value = "";
                }}
              />
              <button
                type="button"
                className="upload-drop"
                disabled={send.busy}
                onClick={() => input.current?.click()}
                onDragOver={(event) => event.preventDefault()}
                onDrop={(event) => {
                  event.preventDefault();
                  const picked = event.dataTransfer.files[0];
                  if (picked) choose(picked);
                }}
              >
                <strong>
                  {mode === "replace"
                    ? t("Choose a file to replace rows")
                    : mode === "append"
                      ? t("Choose a file to add rows")
                      : t("Choose a file or drop it here")}
                </strong>
                {t("UTF-8 · Comma, semicolon, tab or pipe · Up to {size}", {
                  size: uploadSize(options.data.fileBytes),
                })}
              </button>
              {!tableId ? <MyTables /> : null}
            </>
          )
        ) : (
          management()
        )}
      </div>
    </Page>
  );
}
