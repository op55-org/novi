import type { Visualization as StoredVisualization } from "@novi/core";
import type { StoredSettings } from "@novi/viz";
import { useCallback, useState, useSyncExternalStore } from "react";
import { t } from "../../i18n/index.ts";
import { Button, SegmentedControl } from "../../ui/index.ts";
import {
  storedVisualization,
  VisualizationPicker,
  VisualizationSettings,
} from "../visualization/index.ts";
import { Drawer } from "./Drawer.tsx";
import { cardTitle, type QuestionCard } from "./document.ts";
import type { EditorAction } from "./editor.ts";
import type { DashboardRunner } from "./runs.ts";

/**
 * How a card is drawn, on this dashboard only: the visualization picker
 * and its settings, stored as the card's own visualization. The question
 * itself, and other dashboards showing it, keep theirs.
 */
export function VisualizationDrawer({
  card,
  runner,
  dispatch,
  onClose,
}: {
  card: QuestionCard;
  runner: DashboardRunner;
  dispatch: (action: EditorAction) => void;
  onClose: () => void;
}) {
  const [panel, setPanel] = useState<"type" | "settings">("type");
  const state = useSyncExternalStore(
    useCallback((listener: () => void) => runner.subscribe(card.id, listener), [runner, card.id]),
    () => runner.snapshot(card.id),
  );
  if (!card.question.available) return null;
  const own = card.overrides.visualization;
  const visualization = own ?? card.question.visualization;
  const result = state.run && state.run.status !== "failed" ? state.run.result : undefined;
  const set = (next: StoredVisualization, merge?: string) =>
    dispatch({
      type: "change-card",
      id: card.id,
      change: { kind: "overrides", overrides: { visualization: next } },
      ...(merge ? { merge } : {}),
    });
  return (
    <Drawer
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title={cardTitle(card) ?? card.question.name}
      footer={
        own ? (
          <Button
            size="compact"
            variant="quiet"
            onClick={() =>
              dispatch({
                type: "change-card",
                id: card.id,
                change: { kind: "overrides", overrides: { visualization: undefined } },
              })
            }
          >
            {t("Draw as the question does")}
          </Button>
        ) : undefined
      }
    >
      <SegmentedControl
        label={t("Visualization")}
        size="compact"
        value={panel}
        onValueChange={(next) => setPanel(next === "settings" ? "settings" : "type")}
        options={[
          { value: "type", label: t("Visualization") },
          { value: "settings", label: t("Settings") },
        ]}
      />
      {panel === "type" ? (
        <VisualizationPicker
          result={result}
          value={visualization.type}
          onValueChange={(type) =>
            set(storedVisualization(type, visualization.settings, visualization.version))
          }
        />
      ) : (
        <VisualizationSettings
          result={result}
          type={visualization.type}
          settings={visualization.settings}
          version={visualization.version}
          onChange={(settings: StoredSettings, version) =>
            set(storedVisualization(visualization.type, settings, version), "settings")
          }
        />
      )}
    </Drawer>
  );
}
