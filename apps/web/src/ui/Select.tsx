import "./floating.css";
import "./input.css";
import "./Select.css";
import { Check, ChevronDown, ChevronUp } from "lucide-react";
import { Select as Primitive } from "radix-ui";
import { type PointerEvent, type ReactNode, useLayoutEffect, useRef, useState } from "react";
import { cx } from "./cx.ts";
import { useFieldControl } from "./Field.tsx";
import { useFloatingContainer } from "./floating.tsx";
import { styleNonce } from "./styleNonce.ts";

export interface SelectOption {
  value: string;
  label: string;
  /** A line under the label in the list. */
  description?: string;
  icon?: ReactNode;
  disabled?: boolean;
}

export interface SelectProps {
  value: string | null;
  onValueChange: (value: string) => void;
  options: readonly SelectOption[];
  /** Shown while nothing is chosen. */
  placeholder?: string;
  /**
   * What the closed select says in place of the chosen option's label, when
   * what it comes to differs from what was chosen. The list still marks
   * the chosen option.
   */
  shown?: string | undefined;
  disabled?: boolean;
  required?: boolean;
  invalid?: boolean;
  size?: "default" | "compact";
  id?: string;
  name?: string;
  className?: string;
  "aria-label"?: string;
  /** Ids of text that describes it, besides what its `Field` gives. */
  "aria-describedby"?: string | undefined;
}

/**
 * One choice from a short list that needs no search. For long lists, or
 * lists of tables and columns, use `Combobox`.
 */
export function Select({
  value,
  onValueChange,
  options,
  placeholder,
  shown,
  disabled,
  required,
  invalid,
  size = "default",
  id,
  name,
  className,
  "aria-label": ariaLabel,
  "aria-describedby": describedBy,
}: SelectProps) {
  const field = useFieldControl({ id, "aria-describedby": describedBy, invalid, required });
  const container = useFloatingContainer();
  // The list is drawn even while closed, off the page: typing on the closed control picks from
  // it, and in a form a hidden native select repeats it. A screen of many selects would draw
  // every option of each, so one outside a form draws its list once it is reached: focus and
  // the pointer both come before anything the list is needed for.
  const trigger = useRef<HTMLButtonElement>(null);
  const [reached, setReached] = useState(false);
  const reach = () => setReached(true);
  useLayoutEffect(() => {
    if (trigger.current?.closest("form")) setReached(true);
  }, []);
  // At the end of the list the arrow unmounts under a held pointer.
  // The option beneath can then receive both the release and its click.
  const scrolling = useRef(new Set<number>());
  // Browsers that send a MouseEvent for a touch click omit its pointer id.
  const released = useRef<number | null>(null);
  function forget(event: PointerEvent<HTMLDivElement>) {
    scrolling.current.delete(event.pointerId);
    if (released.current === event.pointerId) released.current = null;
  }
  // Mounting the opposite arrow brings the focused option back into view.
  // Touch starts without the pointer move that normally hands focus to the list.
  function focusList(event: PointerEvent<HTMLDivElement>) {
    scrolling.current.add(event.pointerId);
    event.currentTarget.closest<HTMLElement>('[role="listbox"]')?.focus({ preventScroll: true });
  }

  return (
    <Primitive.Root
      value={value ?? undefined}
      onValueChange={onValueChange}
      onOpenChange={(open) => {
        if (!open) {
          scrolling.current.clear();
          released.current = null;
        }
      }}
      disabled={disabled}
      required={field.required}
      name={name}
    >
      <Primitive.Trigger
        ref={trigger}
        onFocus={reach}
        onPointerEnter={reach}
        id={field.id}
        aria-label={ariaLabel}
        aria-describedby={field["aria-describedby"]}
        aria-invalid={field["aria-invalid"]}
        className={cx("ui-input", "ui-input--trigger", className)}
        data-size={size}
      >
        <Primitive.Value placeholder={placeholder}>
          {shown ?? options.find((option) => option.value === value)?.label}
        </Primitive.Value>
        <ChevronDown aria-hidden />
      </Primitive.Trigger>
      {reached ? (
        <Primitive.Portal container={container}>
          <Primitive.Content
            className="ui-floating ui-select__content"
            onPointerDownCapture={forget}
            onPointerCancelCapture={forget}
            onPointerUpCapture={(event) => {
              const held = scrolling.current.has(event.pointerId);
              // Another finger can lift before the primary touch's compatibility click.
              if (event.isPrimary || held) released.current = event.pointerId;
              if (held) event.stopPropagation();
            }}
            onClickCapture={(event) => {
              if (!event.detail) return;
              const click = event.nativeEvent;
              const id =
                "pointerId" in click && typeof click.pointerId === "number" && click.pointerId > 0
                  ? click.pointerId
                  : released.current;
              if (id !== null && scrolling.current.delete(id)) event.stopPropagation();
              if (released.current === id) released.current = null;
            }}
            position="popper"
            sideOffset={4}
            collisionPadding={8}
          >
            <Primitive.ScrollUpButton onPointerDown={focusList} className="ui-select__scroll">
              <ChevronUp size={16} aria-hidden />
            </Primitive.ScrollUpButton>
            <Primitive.Viewport className="ui-select__viewport" nonce={styleNonce()}>
              {options.map((option) => (
                <Primitive.Item
                  key={option.value}
                  value={option.value}
                  disabled={option.disabled}
                  textValue={option.label}
                  className="ui-item"
                >
                  {option.icon}
                  <span className="ui-item__label">
                    <Primitive.ItemText>{option.label}</Primitive.ItemText>
                    {option.description ? (
                      <span className="ui-item__description">{option.description}</span>
                    ) : null}
                  </span>
                  <Primitive.ItemIndicator className="ui-item__check">
                    <Check size={16} aria-hidden />
                  </Primitive.ItemIndicator>
                </Primitive.Item>
              ))}
            </Primitive.Viewport>
            <Primitive.ScrollDownButton onPointerDown={focusList} className="ui-select__scroll">
              <ChevronDown size={16} aria-hidden />
            </Primitive.ScrollDownButton>
          </Primitive.Content>
        </Primitive.Portal>
      ) : null}
    </Primitive.Root>
  );
}
