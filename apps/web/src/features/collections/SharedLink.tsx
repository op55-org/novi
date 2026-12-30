import { useRouter } from "@tanstack/react-router";
import { Copy } from "lucide-react";
import { useState } from "react";
import { t } from "../../i18n/index.ts";
import { Button, Checkbox, Field, Skeleton, TextField } from "../../ui/index.ts";
import type { OnScreen } from "../dashboards/on-screen.ts";
import { useCopied } from "./last-copied.tsx";

/**
 * The longest address Share gives. A longer one opens in some browsers and
 * is refused by the servers and mail programs between them and Novi.
 */
export const LONGEST_ADDRESS = 8000;

/**
 * The link to a question or a dashboard and its Copy, one field. Where the
 * page shows something other than it opens on, the link keeps that unless
 * the person says not to, and says what it is. Values that do not fit in an
 * address are not cut: the link goes without any, and says so.
 */
export function SharedLink({
  kind,
  id,
  label,
  shown,
}: {
  kind: "question" | "dashboard";
  id: string;
  label: string;
  /** What the page shows other than its defaults, null for nothing; undefined until it knows. */
  shown: OnScreen | null | undefined;
}) {
  const router = useRouter();
  const [keep, setKeep] = useState(true);
  const { copied, press, finish } = useCopied("link");
  // The address pressed last, and whether it could not be copied: said of that one alone.
  const [pressed, setPressed] = useState<{ url: string; refused: boolean } | null>(null);
  if (shown === undefined) return <Skeleton height={56} />;

  const to = kind === "dashboard" ? "/dashboard/$id" : "/question/$id";
  const address = (search: Record<string, unknown>) =>
    new URL(router.buildLocation({ to, params: { id }, search }).href, window.location.href).href;
  const whole = shown && address(shown.search);
  const tooLong = whole !== null && whole.length > LONGEST_ADDRESS;
  const url = whole !== null && keep && !tooLong ? whole : address({});
  const same = pressed?.url === url;

  const copy = async () => {
    press();
    setPressed({ url, refused: false });
    try {
      await navigator.clipboard.writeText(url);
      finish();
    } catch {
      setPressed({ url, refused: true });
    }
  };

  return (
    <>
      {shown && !tooLong ? (
        <Checkbox checked={keep} onCheckedChange={setKeep} description={shown.words}>
          {shown.what === "filters" ? t("Keep the filters") : t("Keep the tab")}
        </Checkbox>
      ) : null}
      {tooLong ? (
        <p className="app-share__line">
          {t("The filters are too long for a link. This one opens without them.")}
        </p>
      ) : null}
      <Field label={label}>
        <div className="app-share__link">
          <TextField
            readOnly
            value={url}
            onFocus={(event) => event.currentTarget.select()}
            spellCheck={false}
          />
          <Button icon={<Copy aria-hidden />} onClick={() => void copy()}>
            <span aria-live="polite">{same && copied ? t("Copied") : t("Copy")}</span>
          </Button>
        </div>
      </Field>
      {same && pressed.refused ? (
        <p className="app-share__line" role="alert">
          {t("Novi could not copy the link. Select it and copy it.")}
        </p>
      ) : null}
    </>
  );
}
