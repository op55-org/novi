import type { ResultSet } from "@novi/core";
import { Sparkles } from "lucide-react";
import type { ButtonHTMLAttributes } from "react";
import { t } from "../../i18n/index.ts";
import { Button } from "../../ui/index.ts";
import { VisualizationIcon } from "./icons.tsx";
import { statsOf } from "./loading.ts";
import { useVisualizationRegistry } from "./registry.tsx";
import { automaticType } from "./state.ts";

export interface VisualizationPickerButtonProps
  extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, "children" | "type"> {
  /** The stored type: a registered id, or "auto". */
  value: string;
  /** The result drawn, which says what "auto" draws; none while the first run goes. */
  result: ResultSet | undefined;
  /** Shows that the picker it opens is open. */
  pressed?: boolean;
}

/**
 * The button that opens the visualization picker: the type's own icon and
 * name ("Bar"), which a toggle of chart and table beside it does not
 * repeat; its accessible name says what it is ("Chart type: Bar").
 * "Automatic" shows the name of what it draws now, after its own mark.
 */
export function VisualizationPickerButton({
  value,
  result,
  pressed = false,
  ...rest
}: VisualizationPickerButtonProps) {
  const registry = useVisualizationRegistry();
  const automatic = value === "auto";
  const drawn =
    automatic && result !== undefined
      ? registry.get(automaticType(registry, result, statsOf(result)))
      : registry.get(value);
  const name = drawn === undefined ? (automatic ? t("Automatic") : value) : t(drawn.name);
  return (
    <Button
      {...rest}
      size="compact"
      variant={pressed ? "secondary" : "quiet"}
      aria-pressed={pressed}
      aria-expanded={pressed}
      aria-label={
        automatic && drawn !== undefined
          ? t("Chart type: Automatic, {name}", { name })
          : t("Chart type: {name}", { name })
      }
      icon={
        automatic ? (
          <Sparkles aria-hidden />
        ) : drawn !== undefined ? (
          <VisualizationIcon icon={drawn.icon} />
        ) : undefined
      }
    >
      {name}
    </Button>
  );
}
