import {
  agentAdminRoutes,
  agentAppAdminRoutes,
  isNoviError,
  type RegisteredApp,
  redirectAddressProblem,
} from "@novi/core";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useEffect, useState } from "react";
import { apiKey, apiQuery, call } from "../../../api/index.ts";
import { useSubmit } from "../../../app/saving.tsx";
import { t } from "../../../i18n/index.ts";
import {
  Button,
  Checkbox,
  ConfirmDialog,
  Dialog,
  DialogError,
  DialogFooter,
  ErrorState,
  Field,
  Loading,
  SkeletonText,
  serverFieldErrors,
  TextArea,
  TextField,
  useToast,
} from "../../../ui/index.ts";

/**
 * The apps an administrator registers by hand, for one that cannot make
 * itself known: each with the addresses it may send people back to, and
 * removed here, which disconnects whoever connected it.
 */
export function RegisteredApps() {
  const queryClient = useQueryClient();
  const list = useQuery(apiQuery(agentAppAdminRoutes.list));
  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState<RegisteredApp | null>(null);
  const refresh = () =>
    queryClient.invalidateQueries({ queryKey: apiKey(agentAppAdminRoutes.list) });
  return (
    <section className="agents-tokens" aria-labelledby="agents-apps-title">
      <h2 id="agents-apps-title" className="agents-tokens__title">
        {t("Registered apps")}
      </h2>
      {list.isPending ? (
        <Loading label={t("Loading the apps")}>
          <SkeletonText lines={2} />
        </Loading>
      ) : list.isError ? (
        <ErrorState
          size="compact"
          align="start"
          title={t("Novi could not load the apps")}
          error={list.error}
          onRetry={() => void list.refetch()}
          retrying={list.isRefetching}
          headingLevel={3}
        />
      ) : list.data.apps.length > 0 ? (
        <ul className="agents-tokens__list">
          {list.data.apps.map((app) => (
            <li key={app.id} className="agents-tokens__token">
              <div className="agents-tokens__text">
                <span className="agents-tokens__name">{app.name}</span>
                <span className="agents-tokens__facts">
                  {[
                    t("Client ID {id}", { id: app.id }),
                    ...app.addresses,
                    ...(app.secret ? [t("Has a secret")] : []),
                    app.people === 1
                      ? t("Connected by 1 person")
                      : t("Connected by {count} people", { count: app.people }),
                  ].join(" · ")}
                </span>
              </div>
              <Button size="compact" onClick={() => setRemoving(app)}>
                {t("Remove")}
              </Button>
            </li>
          ))}
        </ul>
      ) : null}
      <div>
        <Button onClick={() => setAdding(true)}>{t("Register an app")}</Button>
      </div>
      <RegisterDialog open={adding} onOpenChange={setAdding} onMade={() => void refresh()} />
      <ConfirmDialog
        open={removing !== null}
        onOpenChange={(open) => (open ? null : setRemoving(null))}
        tone="danger"
        title={t("Remove “{name}”?", { name: removing?.name ?? "" })}
        description={t("Everyone who connected it is disconnected at once.")}
        confirmLabel={t("Remove")}
        onConfirm={async () => {
          if (!removing) return;
          await call(agentAppAdminRoutes.remove, { params: { id: removing.id } });
          await Promise.all([
            refresh(),
            queryClient.invalidateQueries({ queryKey: apiKey(agentAdminRoutes.tokens) }),
          ]);
        }}
      />
    </section>
  );
}

/** The addresses written in a field, one a line. */
const linesOf = (text: string) =>
  text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");

/**
 * Registers an app, then shows what it is set up with: its client ID, and
 * its secret once. While it is being made the dialog holds, so a secret is
 * not lost to a closed dialog.
 */
function RegisterDialog({
  open,
  onOpenChange,
  onMade,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onMade: () => void;
}) {
  const toast = useToast();
  const make = useSubmit();
  const [name, setName] = useState("");
  const [addresses, setAddresses] = useState("");
  const [secret, setSecret] = useState(false);
  const [tried, setTried] = useState(false);
  const [made, setMade] = useState<{ app: RegisteredApp; secret: string | null } | null>(null);
  useEffect(() => {
    if (!open) return;
    setName("");
    setAddresses("");
    setSecret(false);
    setTried(false);
    setMade(null);
  }, [open]);
  const close = () => {
    make.end();
    setMade(null);
    onOpenChange(false);
  };

  const server =
    isNoviError(make.error) && make.error.code === "invalid-request"
      ? serverFieldErrors(make.error.details, "body")
      : {};
  const lines = linesOf(addresses);
  const wrong = lines
    .map((line) => ({ line, problem: redirectAddressProblem(line) }))
    .find((each) => each.problem !== null);
  const nameError = tried && name.trim() === "" ? t("A name is needed.") : server.name;
  const addressError = !tried
    ? server.addresses
    : lines.length === 0
      ? t("An address is needed.")
      : wrong
        ? t("{address}: {problem}", { address: wrong.line, problem: wrong.problem ?? "" })
        : server.addresses;
  const submit = (event: FormEvent) => {
    event.preventDefault();
    setTried(true);
    if (name.trim() === "" || lines.length === 0 || wrong) return;
    const body = { name: name.trim(), addresses: lines, secret };
    void make.run(() => call(agentAppAdminRoutes.create, { body }), {
      done: (answer) => {
        setMade(answer);
        onMade();
      },
      doneAfterLeaving: (answer) => {
        onMade();
        if (answer.secret === null) return;
        toast({
          tone: "error",
          title: t("“{name}” was registered but its secret was not shown", {
            name: answer.app.name,
          }),
          description: t("Remove it and register it again."),
        });
      },
    });
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => (next ? onOpenChange(true) : close())}
      title={made ? made.app.name : t("Register an app")}
      held={make.busy}
    >
      {made ? (
        <div className="app-dialog-form">
          <Shown label={t("Client ID")} value={made.app.id} />
          {made.secret === null ? null : (
            <Shown label={t("Secret")} value={made.secret} help={t("Shown once.")} />
          )}
          <DialogFooter>
            <Button variant="primary" onClick={close}>
              {t("Done")}
            </Button>
          </DialogFooter>
        </div>
      ) : (
        <form className="app-dialog-form" onSubmit={submit} noValidate>
          <Field label={t("Name")} error={nameError} required>
            <TextField
              value={name}
              onChange={(event) => setName(event.target.value)}
              autoFocus
              maxLength={255}
            />
          </Field>
          <Field
            label={t("Sends people back to")}
            help={t("One address a line.")}
            error={addressError}
            required
          >
            <TextArea
              value={addresses}
              onChange={(event) => setAddresses(event.target.value)}
              rows={3}
              spellCheck={false}
            />
          </Field>
          <Checkbox checked={secret} onCheckedChange={setSecret}>
            {t("It can keep a secret")}
          </Checkbox>
          <DialogError error={make.error && !nameError && !addressError ? make.error : null} />
          <DialogFooter>
            <Button onClick={close}>{t("Cancel")}</Button>
            <Button type="submit" variant="primary" loading={make.busy}>
              {t("Register")}
            </Button>
          </DialogFooter>
        </form>
      )}
    </Dialog>
  );
}

/** One value to copy into the app's settings. */
function Shown({ label, value, help }: { label: string; value: string; help?: string }) {
  return (
    <Field label={label} help={help}>
      <TextField
        readOnly
        value={value}
        onFocus={(event) => event.currentTarget.select()}
        spellCheck={false}
        className="agents-app__value"
      />
    </Field>
  );
}
