import { type FormEvent, useState } from "react";
import { t } from "../../../i18n/index.ts";
import { Button, Dialog, DialogFooter, Field, TextField } from "../../../ui/index.ts";

/** A question card's title on this dashboard; empty puts back the question's name. */
export function TitleDialog({
  open,
  onOpenChange,
  title,
  placeholder,
  onSave,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  /** The question's own name, shown while the field is empty. */
  placeholder: string;
  onSave: (title: string) => void;
}) {
  const [value, setValue] = useState(title);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    onSave(value.trim());
    onOpenChange(false);
  };
  return (
    <Dialog open={open} onOpenChange={onOpenChange} title={t("Change title")}>
      <form className="app-dialog-form" onSubmit={submit} noValidate>
        <Field label={t("Title")}>
          <TextField
            value={value}
            placeholder={placeholder}
            maxLength={255}
            autoFocus
            onChange={(event) => setValue(event.target.value)}
          />
        </Field>
        <DialogFooter>
          <Button onClick={() => onOpenChange(false)}>{t("Cancel")}</Button>
          <Button type="submit" variant="primary">
            {t("Change title")}
          </Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}
