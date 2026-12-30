import { type PublicLink, publicLinkRoutes } from "@novi/core";
import { Copy } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { call } from "../../api/index.ts";
import { useSubmit } from "../../app/saving.tsx";
import { t } from "../../i18n/index.ts";
import { Button, DialogError, Field, TextField } from "../../ui/index.ts";
import { useCopied } from "./last-copied.tsx";

/** Asks the clipboard at once, as a browser wants after a click, for text that is on its way. */
async function copyLater(text: Promise<string>): Promise<void> {
  if (typeof ClipboardItem === "undefined" || !navigator.clipboard?.write)
    return navigator.clipboard.writeText(await text);
  const plain = "text/plain";
  const blob = text.then((words) => new Blob([words], { type: plain }));
  // Whoever asked for the text says why there is none.
  blob.catch(() => {});
  await navigator.clipboard.write([new ClipboardItem({ [plain]: blob })]);
}

/**
 * Copies the address of one public link. It is asked for at each press and
 * kept nowhere: not among what the page has read, and on screen only where
 * the browser refuses to copy, for the person to copy it by hand, until
 * they are done or press another Copy.
 */
export function CopyAddress({ link, focused }: { link: PublicLink; focused: boolean }) {
  const asking = useSubmit();
  const button = useRef<HTMLButtonElement>(null);
  const { outcome, passed, press, finish } = useCopied(link.id);
  const copied = outcome === "copied";
  const [byHand, setByHand] = useState<string | null>(null);
  useEffect(() => {
    if (focused) button.current?.focus();
  }, [focused]);
  // Something else was copied meanwhile: an address still on its way must not take its place, and
  // one shown to copy by hand goes.
  const { end } = asking;
  useEffect(() => {
    if (!passed) return;
    end();
    setByHand(null);
  }, [passed, end]);

  const copy = () => {
    const attempt = press();
    setByHand(null);
    void asking.run(
      async ({ signal }) => {
        const address = call(
          publicLinkRoutes.address,
          { params: { id: link.id } },
          { signal },
        ).then(({ token }) => new URL(`/public#${token}`, window.location.href).href);
        const done = copyLater(address).then(
          () => true,
          () => false,
        );
        return { address: await address, done: await done };
      },
      {
        done: ({ address, done }) => {
          finish(attempt, done ? "copied" : "refused");
          if (!done) setByHand(address);
        },
      },
    );
  };

  return (
    <>
      <Button
        ref={button}
        size="compact"
        icon={<Copy aria-hidden />}
        loading={asking.busy}
        aria-label={copied ? undefined : t("Copy the address of “{label}”", { label: link.label })}
        onClick={copy}
      >
        <span aria-live="polite">{copied ? t("Copied") : t("Copy")}</span>
      </Button>
      {byHand !== null ? (
        <Field label={t("Select the address and copy it")} className="sharing__by-hand">
          <div>
            <TextField
              readOnly
              autoFocus
              value={byHand}
              onFocus={(event) => event.currentTarget.select()}
              spellCheck={false}
            />
            <Button
              onClick={() => {
                setByHand(null);
                button.current?.focus();
              }}
            >
              {t("Hide")}
            </Button>
          </div>
        </Field>
      ) : null}
      <DialogError error={asking.error} />
    </>
  );
}
