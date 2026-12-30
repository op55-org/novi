import type { Parameter, ParameterValue, ParameterValues } from "@novi/core";
import { valueFits } from "@novi/query";
import { t } from "../../../i18n/index.ts";
import { Button, Notice } from "../../../ui/index.ts";

/**
 * A line for each filter given a value it cannot take, as a report's link
 * gives one that was changed since to another kind of column. Its cards
 * are refused, and clearing it is how a reader goes on.
 */
export function MisfitNotices({
  parameters,
  values,
  onChange,
}: {
  parameters: readonly Parameter[];
  values: ParameterValues;
  onChange: (parameter: Parameter, value: ParameterValue) => void;
}) {
  return parameters
    .filter((parameter) => !valueFits(parameter, values[parameter.id]))
    .map((parameter) => (
      <Notice
        key={parameter.id}
        role="alert"
        action={
          <Button size="compact" onClick={() => onChange(parameter, null)}>
            {t("Clear {filter}", { filter: parameter.name })}
          </Button>
        }
      >
        {t("The value in this link does not fit {filter}.", { filter: parameter.name })}
      </Notice>
    ));
}
