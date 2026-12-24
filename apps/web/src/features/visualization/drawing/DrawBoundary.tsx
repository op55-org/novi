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
  visitor: boolean | undefined;
  /** Guards a part of a drawing, whose failure takes the part's own line (`Failure`). */
  part?: boolean;
  children: (onFailure: ReportFailure) => ReactNode;
}

interface BoundaryState {
  /** What was thrown while drawing what the boundary guards; null for nothing. */
  failure: { error: unknown } | null;
  guarding: unknown;
}

/**
 * Holds what a drawing throws while it renders (Herceg refusing options it
 * was given) and what it reports after, so one visualization that cannot
 * draw never takes the page or the dashboard with it, and every failure is
 * shown the same way to whoever is looking.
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
    const { visitor, part = false, children } = this.props;
    if (failure === null) return children(this.report);
    return (
      <Failure
        visitor={visitor}
        title={part ? t("Could not draw") : t("Novi could not draw this visualization")}
        advice={t("Try refreshing the page.")}
        error={failure.error}
        ownMessage
        size={part ? "line" : "compact"}
      />
    );
  }
}
