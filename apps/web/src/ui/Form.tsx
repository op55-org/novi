import "./Form.css";
import type { FormControl, FormSpec, FormValue, Json } from "@novi/core";
import { ChevronRight, Trash2 } from "lucide-react";
import { Collapsible } from "radix-ui";
import { type ReactNode, useId, useState } from "react";
import { t } from "../i18n/index.ts";
import { Button } from "./Button.tsx";
import { Field } from "./Field.tsx";
import { type FormErrors, isVisible, type SecretsState } from "./formValue.ts";
import { LinkButton } from "./Link.tsx";
import { type AskForChoices, ListedSetting } from "./ListedChoices.tsx";
import { NumberField } from "./NumberField.tsx";
import { RadioGroup } from "./RadioGroup.tsx";
import { Select } from "./Select.tsx";
import { Switch } from "./Switch.tsx";
import { TextArea, TextField } from "./TextField.tsx";

export interface FormProps {
  spec: FormSpec;
  /** Reads suggestions for this draft only. A form without it still accepts typed names. */
  choices?: AskForChoices;
  value: FormValue;
  onChange: (value: FormValue) => void;
  /** Which secrets are already stored, so the form can say so and offer to replace them. */
  secrets?: SecretsState;
  /** Messages by control key: from `validateForm`, or from the server. */
  errors?: FormErrors;
  disabled?: boolean;
  /** The host's own controls, after the spec's and before its advanced options. */
  children?: ReactNode;
  /** The host's own advanced controls, in the one "Advanced options" with the spec's. */
  advanced?: ReactNode;
  /** Whether one of the host's advanced controls has an error, which opens "Advanced options". */
  advancedInvalid?: boolean;
  /** The folders a `serverPath` control's files may be in, shown under it. */
  serverFolders?: readonly string[] | undefined;
}

/** A choice's options as the strings selects and radio buttons hold. */
const token = (value: string | number | boolean) => JSON.stringify(value);

/** Choices with up to this many options show as radio buttons; longer ones as a select. */
const RADIO_LIMIT = 4;

/**
 * The fields of a form described as data (`FormSpec` in `@novi/core`): a
 * driver's connection settings, a sign-in provider's settings. Put it in a
 * `<form>` with its buttons; check the value with `validateForm` and send
 * `formValueToSubmit(spec, value)`.
 *
 * Controls with `visibleWhen` show only while the control they depend on
 * has one of the listed values. A form has one disclosure, "Advanced
 * options", closed, at its end: every section's advanced controls and the
 * host's, opened by itself when one of them has an error. Sections are
 * grouped by space; a section's title and description are drawn when the
 * spec gives them, which should be rare.
 */
export function Form({
  spec,
  choices,
  value,
  onChange,
  secrets = {},
  errors = {},
  disabled,
  children,
  advanced,
  advancedInvalid = false,
  serverFolders,
}: FormProps) {
  const set = (key: string, next: Json | undefined) => {
    const copy: Record<string, Json> = { ...value };
    if (next === undefined) delete copy[key];
    else copy[key] = next;
    onChange(copy);
  };

  const render = (control: FormControl) => (
    <FormControlField
      key={control.key}
      serverFolders={serverFolders}
      control={control}
      choices={choices}
      value={value[control.key]}
      stored={secrets[control.key]?.set === true}
      lost={secrets[control.key]?.lost === true}
      error={errors[control.key]}
      disabled={disabled}
      onChange={(next) => set(control.key, next)}
    />
  );
  const shown = spec.sections.map((section) =>
    section.controls.filter((control) => isVisible(control, value)),
  );
  const hidden = shown.flat().filter((control) => control.advanced);

  return (
    <div className="ui-form">
      {spec.sections.map((section, index) => {
        const basic = (shown[index] ?? []).filter((control) => !control.advanced);
        if (basic.length === 0) return null;
        return (
          <section key={index} className="ui-form__section">
            {section.title || section.description ? (
              <div className="ui-form__section-head">
                {section.title ? <h3 className="ui-form__section-title">{section.title}</h3> : null}
                {section.description ? (
                  <p className="ui-form__section-description">{section.description}</p>
                ) : null}
              </div>
            ) : null}
            {basic.map(render)}
          </section>
        );
      })}
      {children}
      {hidden.length > 0 || advanced ? (
        <AdvancedOptions
          hasError={advancedInvalid || hidden.some((control) => errors[control.key] !== undefined)}
        >
          {hidden.map(render)}
          {advanced}
        </AdvancedOptions>
      ) : null}
    </div>
  );
}

/**
 * A form's one "Advanced options": closed, at the form's end, holding what
 * most people never change. An error in it opens it.
 */
export function AdvancedOptions({
  hasError = false,
  children,
}: {
  hasError?: boolean;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  return (
    <Collapsible.Root open={open || hasError} onOpenChange={setOpen} className="ui-form__advanced">
      <Collapsible.Trigger className="ui-form__advanced-toggle">
        <ChevronRight aria-hidden />
        {t("Advanced options")}
      </Collapsible.Trigger>
      <Collapsible.Content className="ui-form__advanced-body">{children}</Collapsible.Content>
    </Collapsible.Root>
  );
}

interface ControlProps {
  control: FormControl;
  choices: AskForChoices | undefined;
  value: Json | undefined;
  /** For a secret: whether a value is stored. */
  stored: boolean;
  /** For a stored secret: whether the server cannot read it. */
  lost: boolean;
  error: string | undefined;
  disabled: boolean | undefined;
  onChange: (value: Json | undefined) => void;
  serverFolders: readonly string[] | undefined;
}

/** A control's sentence, and for a path on the server, the folders it may be in. */
function helpOf(control: FormControl, folders: readonly string[] | undefined): ReactNode {
  if (control.kind !== "text" || !control.serverPath || !folders || folders.length === 0) {
    return control.help;
  }
  return (
    <>
      {control.help ? <span>{control.help} </span> : null}
      <span className="ui-form__folders">
        {t("Folders Novi may open files from:")}{" "}
        {folders.map((folder, index) => (
          <span key={folder}>
            {index > 0 ? ", " : null}
            <code>{folder}</code>
          </span>
        ))}
      </span>
    </>
  );
}

function FormControlField({
  control,
  choices,
  value,
  stored,
  lost,
  error,
  disabled,
  onChange,
  serverFolders,
}: ControlProps) {
  const id = useId();
  // "Optional" only where the control can be left empty: one with a default always has a value.
  const optional =
    !control.required &&
    control.kind !== "toggle" &&
    !("default" in control && control.default !== undefined);
  switch (control.kind) {
    case "toggle":
      return (
        <Switch
          checked={value === true}
          onCheckedChange={onChange}
          disabled={disabled}
          description={control.help}
        >
          {control.label}
        </Switch>
      );
    case "choice": {
      const options = control.options.map((option) => ({
        value: token(option.value),
        label: option.label,
        description: option.help,
      }));
      const current =
        value === undefined || value === null ? null : token(value as string | number | boolean);
      const choose = (picked: string) => {
        const option = control.options.find((candidate) => token(candidate.value) === picked);
        if (option) onChange(option.value);
      };
      if (control.options.length <= RADIO_LIMIT) {
        return (
          <RadioGroup
            legend={control.label}
            help={control.help}
            error={error}
            optional={optional}
            value={current}
            onValueChange={choose}
            options={options}
            disabled={disabled}
          />
        );
      }
      return (
        <Field
          id={id}
          label={control.label}
          help={control.help}
          error={error}
          optional={optional}
          required={control.required}
        >
          <Select
            value={current}
            onValueChange={choose}
            options={options}
            disabled={disabled}
            placeholder={t("Choose…")}
          />
        </Field>
      );
    }
    case "listed":
      return (
        <Field
          id={id}
          label={control.label}
          help={control.help}
          error={error}
          optional={optional}
          required={control.required}
        >
          <ListedSetting
            control={control}
            value={typeof value === "string" ? value : ""}
            ask={choices}
            disabled={disabled}
            onChange={onChange}
          />
        </Field>
      );
    case "number":
      return (
        <Field
          id={id}
          label={control.label}
          help={control.help}
          error={error}
          optional={optional}
          required={control.required}
        >
          <NumberField
            value={typeof value === "number" ? value : null}
            onValueChange={(next) => onChange(next === null ? undefined : next)}
            min={control.min}
            max={control.max}
            integer={control.integer}
            placeholder={control.placeholder}
            disabled={disabled}
          />
        </Field>
      );
    case "secret":
      return (
        <Field
          id={id}
          label={control.label}
          help={
            lost && value !== null
              ? t("Novi cannot read the saved value with its secret key. Enter it again.")
              : control.help
          }
          error={error}
          optional={optional}
          required={control.required}
        >
          <SecretInput
            id={id}
            label={control.label}
            multiline={control.multiline === true}
            value={value}
            stored={stored}
            lost={lost}
            required={control.required === true}
            disabled={disabled}
            onChange={onChange}
          />
        </Field>
      );
    default:
      return (
        <Field
          id={id}
          label={control.label}
          help={helpOf(control, serverFolders)}
          error={error}
          optional={optional}
          required={control.required}
        >
          {control.multiline ? (
            <TextArea
              value={typeof value === "string" ? value : ""}
              onChange={(event) => onChange(event.target.value)}
              placeholder={control.placeholder}
              disabled={disabled}
            />
          ) : (
            <TextField
              value={typeof value === "string" ? value : ""}
              onChange={(event) => onChange(event.target.value)}
              placeholder={control.placeholder}
              disabled={disabled}
              autoComplete="off"
              spellCheck={false}
            />
          )}
        </Field>
      );
  }
}

interface SecretInputProps {
  id: string;
  label: string;
  multiline: boolean;
  /** Absent: keep the stored one. Text: replace it. Null: remove it. */
  value: Json | undefined;
  stored: boolean;
  lost: boolean;
  required: boolean;
  disabled: boolean | undefined;
  onChange: (value: Json | undefined) => void;
}

/**
 * A password, key, or certificate. A stored one is never shown, only said
 * to exist, with a way to replace it (and to remove it, when it is
 * optional). One the server cannot read is asked for again.
 */
function SecretInput({
  id,
  label,
  multiline,
  value,
  stored,
  lost,
  required,
  disabled,
  onChange,
}: SecretInputProps) {
  if (stored && !lost && value === undefined) {
    return (
      <div className="ui-secret">
        <span className="ui-secret__saved" id={`${id}-state`}>
          {t("Saved. It is not shown.")}
        </span>
        <Button
          id={id}
          disabled={disabled}
          onClick={() => onChange("")}
          aria-label={t("Replace {label}", { label })}
          aria-describedby={`${id}-state`}
        >
          {t("Replace")}
        </Button>
        {required ? null : (
          <Button
            variant="quiet"
            icon={<Trash2 />}
            disabled={disabled}
            onClick={() => onChange(null)}
            aria-label={t("Remove {label}", { label })}
          >
            {t("Remove")}
          </Button>
        )}
      </div>
    );
  }
  if (stored && value === null) {
    return (
      <div className="ui-secret">
        <span className="ui-secret__saved" data-removing="">
          {t("{label} will be removed when you save.", { label })}
        </span>
        <Button
          id={id}
          disabled={disabled}
          onClick={() => onChange(undefined)}
          aria-label={t("Keep {label}", { label })}
        >
          {t("Keep it")}
        </Button>
      </div>
    );
  }
  const text = typeof value === "string" ? value : "";
  const input = multiline ? (
    <TextArea
      value={text}
      onChange={(event) => onChange(event.target.value)}
      disabled={disabled}
      code
      autoComplete="off"
      placeholder={stored ? t("Enter the new value") : undefined}
    />
  ) : (
    <TextField
      type="password"
      value={text}
      onChange={(event) => onChange(event.target.value)}
      disabled={disabled}
      autoComplete="new-password"
      placeholder={stored ? t("Enter the new value") : undefined}
    />
  );
  if (!stored || (lost && required)) return input;
  return (
    <div className="ui-secret__replace">
      {input}
      <LinkButton onClick={() => onChange(lost ? null : undefined)} disabled={disabled}>
        {lost ? t("Remove the saved value") : t("Keep the saved value")}
      </LinkButton>
    </div>
  );
}
