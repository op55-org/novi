import { Sparkles } from "lucide-react";
import type { ButtonHTMLAttributes, Ref } from "react";
import { t } from "../../i18n/index.ts";
import { Button } from "../../ui/index.ts";
import { VisualizationIcon } from "./icons.tsx";
import { useVisualizationRegistry } from "./registry.tsx";

export interface VisualizationPickerButtonProps
  extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, "children" | "type"> {
  /** The stored type: a registered id, or "auto". */
  value: string;
  /** The type it draws as now (`typeNow`), which is what "auto" stands for; null while that is not known. */
  drawn: string | null;
  /** Shows that the picker it opens is open. */
  pressed?: boolean;
  ref?: Ref<HTMLButtonElement>;
}

/**
 * The button that opens the visualization picker: the icon and name of what
 * the question draws now ("Bar", "Table"), "Automatic" included, whose own
 * mark and name show only while nothing is known of the answer. Its
 * accessible name says what it is of ("Visualization: Bar").
 */
export function VisualizationPickerButton({
  value,
  drawn: type,
  pressed = false,
  ...rest
}: VisualizationPickerButtonProps) {
  const registry = useVisualizationRegistry();
  const automatic = value === "auto";
  const drawn = type === null ? undefined : registry.get(type);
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
          ? t("Visualization: Automatic, {name}", { name })
          : t("Visualization: {name}", { name })
      }
      icon={
        drawn !== undefined ? (
          <VisualizationIcon icon={drawn.icon} />
        ) : automatic ? (
          <Sparkles aria-hidden />
        ) : undefined
      }
    >
      {name}
    </Button>
  );
}
