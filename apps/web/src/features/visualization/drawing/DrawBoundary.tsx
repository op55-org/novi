import { Component, type ReactNode } from "react";
import { t } from "../../../i18n/index.ts";
import { Failure } from "../Failure.tsx";

/**
 * Hands the boundary what a drawing met outside a render (while it paints,
 * a canvas the browser took back, a renderer that threw as it mounted).
 * `drawing` is the one that met it: one no longer guarded is not heard.
 */
export type ReportFailure = (error: unknown, drawing: unknown) => void;

interface BoundaryProps {
  /** What the boundary guards: a new one clears an error caught for the last. */
  guarding: unknown;
  /** What failed, in place of the visualization: for a boundary around something else of it. */
  title?: string;
  /** Guards a part of a drawing, whose failure takes the part's own line (`Failure`). */
  part?: boolean;
  /** Puts a failure where what the boundary guards would have made its own place. */
  frame?: (failure: ReactNode) => ReactNode;
  children: (onFailure: ReportFailure) => ReactNode;
}

interface BoundaryState {
  /** What was thrown while drawing what the boundary guards; null for nothing. */
  failure: { error: unknown } | null;
  guarding: unknown;
}

/**
 * Holds what a visualization throws while it is chosen or rendered (its
 * definition asked whether it fits, Herceg refusing options it was given)
 * and what it reports after, so one that cannot draw never takes the page
 * or the dashboard with it, and every failure is shown the same way to
 * whoever is looking.
 */
export class DrawBoundary extends Component<BoundaryProps, BoundaryState> {
  override state: BoundaryState = { failure: null, guarding: undefined };

  static getDerivedStateFromProps(props: BoundaryProps, state: BoundaryState) {
    return props.guarding === state.guarding ? null : { failure: null, guarding: props.guarding };
  }

  static getDerivedStateFromError(error: unknown) {
    return { failure: { error } };
  }

  /** Keeps its reference, so a drawing that reads it is not made again. */
  readonly report: ReportFailure = (error, drawing) => {
    if (drawing === this.props.guarding) this.setState({ failure: { error } });
  };

  override render() {
    const { failure } = this.state;
    const { title, part = false, frame = (shown: ReactNode) => shown, children } = this.props;
    if (failure === null) return children(this.report);
    return frame(
      <Failure
        title={
          title ?? (part ? t("Could not draw") : t("Novi could not draw this visualization"))
        }
        advice={t("Try refreshing the page.")}
        error={failure.error}
        ownMessage
        size={part ? "line" : "compact"}
      />,
    );
  }
}
