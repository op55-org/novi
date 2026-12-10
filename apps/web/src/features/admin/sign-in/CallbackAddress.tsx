import { Copy } from "lucide-react";
import { t } from "../../../i18n/index.ts";
import { Button, Field, TextField, useToast } from "../../../ui/index.ts";

/**
 * The one address to register at the provider, where it sends people back
 * after they sign in, with Copy beside it.
 */
export function CallbackAddress({ url }: { url: string }) {
  const toast = useToast();
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(url);
      toast({ tone: "success", title: t("Copied") });
    } catch {
      toast({
        tone: "error",
        title: t("Novi could not copy the address"),
        description: t("Select it and copy it."),
      });
    }
  };
  return (
    <Field label={t("Callback address")} className="signin-callback">
      <div className="signin-callback__row">
        <TextField
          readOnly
          value={url}
          onFocus={(event) => event.currentTarget.select()}
          spellCheck={false}
        />
        <Button icon={<Copy />} onClick={() => void copy()}>
          {t("Copy")}
        </Button>
      </div>
    </Field>
  );
}
