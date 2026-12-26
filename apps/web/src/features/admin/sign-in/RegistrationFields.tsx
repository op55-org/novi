import type { Registration } from "@novi/core";
import { Copy } from "lucide-react";
import { t } from "../../../i18n/index.ts";
import { Button, Field, TextField, useToast } from "../../../ui/index.ts";

/**
 * What to register at the provider, as its kind says: each value with Copy
 * beside it, named in full for a screen reader where there are several.
 */
export function RegistrationFields({ registration }: { registration: Registration }) {
  const toast = useToast();
  const copy = async (value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      toast({ tone: "success", title: t("Copied") });
    } catch {
      toast({
        tone: "error",
        title: t("Novi could not copy it"),
        description: t("Select it and copy it."),
      });
    }
  };
  if (registration.length === 0) return null;
  return (
    <div className="signin-registration">
      {registration.map(({ label, value }) => (
        <Field key={label} label={label}>
          <div className="signin-registration__row">
            <TextField
              readOnly
              value={value}
              onFocus={(event) => event.currentTarget.select()}
              spellCheck={false}
            />
            <Button
              icon={<Copy />}
              aria-label={registration.length > 1 ? t("Copy {label}", { label }) : undefined}
              onClick={() => void copy(value)}
            >
              {t("Copy")}
            </Button>
          </div>
        </Field>
      ))}
    </div>
  );
}
