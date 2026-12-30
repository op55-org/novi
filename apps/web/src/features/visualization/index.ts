/**
 * Drawing results: one component that draws a result as its chosen (or
 * automatic) visualization in every state, the picker of visualizations,
 * and the settings panel rendered from each visualization's description.
 * The question page and dashboards are built on these. Everything reads the
 * registry the app provides at its root (`VisualizationRegistryProvider`);
 * pages keep the stored type and sparse settings, and pass a run.
 */

export { hasTable, ShowAsTable } from "./AsTable.tsx";
export type {
  ColumnSort,
  HeaderSort,
  PictureFormat,
  ScreenRect,
  TableReads,
  TakesClick,
  VisualizationClickEvent,
  VisualizationPicture,
  VisualizationRendered,
  VisualizationRun,
} from "./contracts.ts";
export { expectedType, likelyType } from "./expected.ts";
export { type KeptView, keptView } from "./keptView.ts";
export { preloadDrawing } from "./loading.ts";
export { VisualizationPicker, type VisualizationPickerProps } from "./Picker.tsx";
export {
  VisualizationPickerButton,
  type VisualizationPickerButtonProps,
} from "./PickerButton.tsx";
export { usePictureMenu } from "./pictureMenu.tsx";
export { useVisualizationRegistry, VisualizationRegistryProvider } from "./registry.tsx";
export {
  VisualizationSettings,
  type VisualizationSettingsProps,
} from "./settings/VisualizationSettings.tsx";
export { SignedInProvider } from "./signedIn.tsx";
export {
  isChanged,
  removeAt,
  type SettingPath,
  setAt,
  storedAt,
  storedVisualization,
} from "./sparse.ts";
export {
  automaticType,
  drawnType,
  typeNow,
  type VisualizationState,
  visualizationState,
} from "./state.ts";
export { Visualization, type VisualizationProps } from "./Visualization.tsx";
