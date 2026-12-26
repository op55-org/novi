import {
  canListChoices,
  datasourceRoutes,
  type FormOwner,
  type FormSpec,
  type FormValue,
} from "@novi/core";
import { call } from "../../api/index.ts";
import {
  formControls,
  formValueToSubmit,
  isVisible,
  type SecretsState,
} from "../../ui/formValue.ts";
import type { AskForChoices } from "../../ui/ListedChoices.tsx";

/** The draft's credentials belong only in the POST body, never in a query key or cache. */
export function choicesFor(
  owner: FormOwner,
  spec: FormSpec,
  value: FormValue,
  secrets?: SecretsState,
): AskForChoices {
  return (list, search, signal) => {
    if (!canListChoices(spec, list, value, secrets)) return null;
    // An empty replacement is an edit in progress, even for an optional password.
    // Omitting it from the request would ask with the saved one, which the server may not
    // be able to read.
    if (
      formControls(spec).some((control) => {
        const saved = secrets?.[control.key];
        const current = value[control.key];
        return (
          control.kind === "secret" &&
          saved?.set &&
          (current === "" || (saved.lost && current === undefined)) &&
          isVisible(control, value)
        );
      })
    )
      return null;
    return call(
      datasourceRoutes.choices,
      { body: { owner, list: list.list, search, settings: formValueToSubmit(spec, value) } },
      { signal },
    );
  };
}
