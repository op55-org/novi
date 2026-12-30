import type { ResultSet } from "@novi/core";
import { TABLE_VISUALIZATION } from "@novi/viz";
import { Table2 } from "lucide-react";
import { t } from "../../i18n/index.ts";
import { Button } from "../../ui/index.ts";

/**
 * Whether what is drawn (`typeNow`) can be looked at as its rows: it is not
 * their table already, and the answer, once there is one, has rows.
 */
export const hasTable = (drawn: string | null, result: ResultSet | null): boolean =>
  drawn !== null && drawn !== TABLE_VISUALIZATION && result?.rowCount !== 0;

/**
 * Shows the rows of the answer in place of what it is drawn as, for whoever
 * looks and for now: nothing of the question changes. Absent where there is
 * nothing to switch between (`hasTable`).
 */
export function ShowAsTable({
  drawn,
  result,
  pressed,
  onPressedChange,
}: {
  /** The type drawn now (`typeNow`). */
  drawn: string | null;
  /** The answer drawn; null while the first run goes. */
  result: ResultSet | null;
  pressed: boolean;
  onPressedChange: (pressed: boolean) => void;
}) {
  if (!hasTable(drawn, result)) return null;
  return (
    <Button
      size="compact"
      variant={pressed ? "secondary" : "quiet"}
      icon={<Table2 aria-hidden />}
      aria-pressed={pressed}
      onClick={() => onPressedChange(!pressed)}
    >
      {t("Show as table")}
    </Button>
  );
}
