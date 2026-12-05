import { Component, type ReactNode } from "react";
import { t } from "../../../i18n/index.ts";
import { ErrorState } from "../../../ui/index.ts";

/** What a drawing that failed shows: the result is fine, the picture is not. */
export function DrawFailure({ error, onRetry }: { error: unknown; onRetry?: () => void }) {
  return (
    <div className="viz-state">
      <ErrorState
        size="compact"
        title={t("Novi could not draw this visualization")}
        error={error}
        onRetry={onRetry}
      />
    </div>
  );
}

interface BoundaryProps {
  /** What the boundary guards: a new one clears an error caught for the last. */
  guarding: unknown;
  children: ReactNode;
}

/**
 * Catches what a drawing throws while it renders (Herceg refusing options
 * it was given), so one visualization that cannot draw never takes the
 * page or the dashboard with it.
 */
export class DrawBoundary extends Component<BoundaryProps, BoundaryState> {
  override state: BoundaryState = { error: null, guarding: undefined };

  static getDerivedStateFromProps(props: BoundaryProps, state: BoundaryState) {
    return props.guarding === state.guarding ? null : { error: null, guarding: props.guarding };
  }

  static getDerivedStateFromError(error: unknown) {
    return { error };
  }

  override render() {
    if (this.state.error !== null) return <DrawFailure error={this.state.error} />;
    return this.props.children;
  }
}

interface BoundaryState {
  /** What was thrown while drawing what the boundary guards; null for nothing. */
  error: unknown;
  guarding: unknown;
}
