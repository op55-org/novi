import { Eye, EyeOff } from "lucide-react";
import { useState } from "react";
import { t } from "../i18n/index.ts";
import { IconButton } from "./IconButton.tsx";
import { TextField, type TextFieldProps } from "./TextField.tsx";

export type PasswordFieldProps = Omit<TextFieldProps, "type" | "end">;

/** A password, hidden as it is typed, with a button that shows it to check for typos. */
export function PasswordField(props: PasswordFieldProps) {
  const [shown, setShown] = useState(false);
  return (
    <TextField
      {...props}
      type={shown ? "text" : "password"}
      spellCheck={false}
      autoCapitalize="off"
      end={
        <IconButton
          size="compact"
          label={t("Show password")}
          icon={shown ? <EyeOff /> : <Eye />}
          aria-pressed={shown}
          onClick={() => setShown((current) => !current)}
          disabled={props.disabled}
        />
      }
    />
  );
}
