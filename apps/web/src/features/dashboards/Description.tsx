import { dashboardDocumentSchema } from "@novi/core";
import { useEffect, useId, useRef } from "react";
import { t } from "../../i18n/index.ts";
import { Notice } from "../../ui/index.ts";

/** Why a save would refuse a description; undefined when it would not. */
export function descriptionProblem(description: string | null): string | undefined {
  const checked = dashboardDocumentSchema.shape.description.safeParse(description);
  return checked.success ? undefined : checked.error.issues[0]?.message;
}

export interface DescriptionFieldProps {
  description: string | null;
  onChange: (description: string | null) => void;
  /** Whether the field stays with nothing in it: the person asked for it, or is typing in it. */
  open: boolean;
  onOpenChange: (open: boolean) => void;
  error: string | undefined;
}

/**
 * The dashboard's description in its editor: a field where the page shows
 * it, at the same size. A dashboard without one has no field until the
 * person asks for it (`open`), which puts them in it. As in the name's
 * field, Escape puts back what the field showed when it took focus.
 */
export function DescriptionField({
  description,
  onChange,
  open,
  onOpenChange,
  error,
}: DescriptionFieldProps) {
  const errorId = useId();
  const field = useRef<HTMLTextAreaElement>(null);
  const atFocus = useRef(description);
  useEffect(() => {
    if (!open) return;
    // After the menu it was asked for from has closed, which gives focus back to its button.
    const frame = requestAnimationFrame(() => field.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [open]);
  if (description === null && !open) return null;
  const text = description ?? "";
  return (
    <>
      <textarea
        ref={field}
        className="dash__description dash__description--field"
        aria-label={t("Description")}
        rows={text.split("\n").length}
        value={text}
        aria-invalid={error ? true : undefined}
        aria-describedby={error ? errorId : undefined}
        onFocus={() => {
          atFocus.current = description;
          onOpenChange(true);
        }}
        onBlur={() => onOpenChange(false)}
        onKeyDown={(event) => {
          if (event.key !== "Escape" || event.nativeEvent.isComposing) return;
          event.preventDefault();
          event.stopPropagation();
          onChange(atFocus.current);
          event.currentTarget.blur();
        }}
        onChange={(event) => onChange(event.target.value === "" ? null : event.target.value)}
      />
      {error ? (
        <Notice role="alert" tone="danger">
          <span id={errorId}>{error}</span>
        </Notice>
      ) : null}
    </>
  );
}
