import { Copy } from "lucide-react";
import { t } from "../../../i18n/index.ts";
import { Button, Field, TextField, useCopy } from "../../../ui/index.ts";

/**
 * The one address to register at the provider, where it sends people back
 * after they sign in, with Copy beside it.
 */
export function CallbackAddress({ url }: { url: string }) {
  const copy = useCopy();
  return (
    <Field label={t("Callback address")} className="signin-callback">
      <div className="signin-callback__row">
        <TextField
          readOnly
          value={url}
          onFocus={(event) => event.currentTarget.select()}
          spellCheck={false}
        />
        <Button
          icon={<Copy />}
          onClick={() => void copy(url, t("Novi could not copy the address"))}
        >
          {t("Copy")}
        </Button>
      </div>
    </Field>
  );
}
