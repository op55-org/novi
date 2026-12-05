import { RotateCcw } from "lucide-react";
import { type ReactNode, useId } from "react";
import { t } from "../../../i18n/index.ts";
import { IconButton } from "../../../ui/index.ts";

/** What a setting's control is given to be labelled and described. */
export interface SettingIds {
  id: string;
  "aria-describedby": string | undefined;
}

export interface SettingRowProps {
  label: string;
  help?: string | undefined;
  /** Someone changed it: it is marked, and can be put back to automatic. */
  changed: boolean;
  onReset: () => void;
  /**
   * `label` puts the name in a `<label>` for the control's id; `group`
   * names a group of controls (swatches, a list) for assistive technology.
   */
  labelAs?: "label" | "group";
  children: (ids: SettingIds) => ReactNode;
}

/**
 * One setting: its name, a mark and a way back to automatic once it was
 * changed, its control, and a sentence of help.
 */
export function SettingRow({
  label,
  help,
  changed,
  onReset,
  labelAs = "label",
  children,
}: SettingRowProps) {
  const id = useId();
  const helpId = `${id}-help`;
  const labelId = `${id}-label`;
  const ids: SettingIds = { id, "aria-describedby": help ? helpId : undefined };
  const name = (
    <>
      {changed ? <span className="viz-setting__mark" aria-hidden /> : null}
      {label}
      {changed ? <span className="visually-hidden">{t(", changed")}</span> : null}
    </>
  );
  const body = (
    <>
      <div className="viz-setting__head">
        {labelAs === "label" ? (
          <label className="viz-setting__label" htmlFor={id} id={labelId}>
            {name}
          </label>
        ) : (
          <span className="viz-setting__label" id={labelId}>
            {name}
          </span>
        )}
        {changed ? (
          <IconButton
            size="compact"
            icon={<RotateCcw />}
            label={t("Put “{label}” back to automatic", { label })}
            tooltipSide="left"
            onClick={onReset}
          />
        ) : null}
      </div>
      {children(ids)}
      {help ? (
        <p className="viz-setting__help" id={helpId}>
          {help}
        </p>
      ) : null}
    </>
  );
  if (labelAs === "group") {
    return (
      <fieldset
        className="viz-setting"
        data-changed={changed ? "" : undefined}
        aria-labelledby={labelId}
        aria-describedby={help ? helpId : undefined}
      >
        {body}
      </fieldset>
    );
  }
  return (
    <div className="viz-setting" data-changed={changed ? "" : undefined}>
      {body}
    </div>
  );
}
