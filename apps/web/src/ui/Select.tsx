import "./floating.css";
import "./input.css";
import "./Select.css";
import { Check, ChevronDown, ChevronUp } from "lucide-react";
import { Select as Primitive } from "radix-ui";
import {
  type PointerEvent,
  type ReactNode,
  type RefObject,
  useEffect,
  useRef,
  useState,
} from "react";
import { cx } from "./cx.ts";
import { useFieldControl } from "./Field.tsx";
import { useFloatingContainer } from "./floating.tsx";
import { movedOn } from "./returnFocus.ts";
import { styleNonce } from "./styleNonce.ts";
import { useHandOn } from "./valueFocus.ts";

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
  /**
   * What holds the control that takes the chosen option's value
   * (`useValueFocus`). It has the keyboard once a choice has been made and
   * the list has closed; where it holds none, focus returns to the select.
   */
  leadsTo?: RefObject<HTMLElement | null>;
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
 * Hands the keyboard on as the list leaves the page, in the same turn as the
 * choice: focus given back a moment later, as Radix does, comes after what is
 * typed at once. A field cannot take it by itself: it appears while the
 * closing list still keeps focus within.
 */
function HandOn({
  chosen,
  button,
  handOn,
}: {
  /** Whether the list closed because an option was chosen from it. */
  chosen: RefObject<boolean>;
  button: RefObject<HTMLButtonElement | null>;
  handOn: ReturnType<typeof useHandOn>;
}) {
  useEffect(
    () => () => {
      if (!chosen.current) return;
      chosen.current = false;
      handOn(button.current);
    },
    [chosen, button, handOn],
  );
  return null;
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
  leadsTo,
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
  // At the end of the list the arrow unmounts under a held pointer.
  // The option beneath can then receive both the release and its click.
  const scrolling = useRef(new Set<number>());
  // Browsers that send a MouseEvent for a touch click omit its pointer id.
  const released = useRef<number | null>(null);
  const [open, setOpen] = useState(false);
  // Radix tells of a choice only when it changes the value, but closes the list at each, while
  // the option takes the key, release, or click. Nothing else closes the list during those.
  const optionActing = useRef(false);
  const chosen = useRef(false);
  const optionActs = () => {
    optionActing.current = true;
  };
  const optionActed = () => {
    optionActing.current = false;
  };
  const button = useRef<HTMLButtonElement>(null);
  const handOn = useHandOn(leadsTo);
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
      // Never undefined: Radix would keep a first choice itself, and tell of it only once it is drawn.
      value={value ?? ""}
      onValueChange={onValueChange}
      // Kept here, so Radix tells of a close as it happens, not once it has been drawn.
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        chosen.current = !next && optionActing.current;
        if (next) return;
        scrolling.current.clear();
        released.current = null;
      }}
      disabled={disabled}
      required={field.required}
      name={name}
    >
      <Primitive.Trigger
        ref={button}
        id={field.id}
        aria-label={ariaLabel}
        aria-describedby={field["aria-describedby"]}
        aria-invalid={field["aria-invalid"]}
        className={cx("ui-input", "ui-input--trigger", className)}
        data-size={size}
      >
        <Primitive.Value placeholder={placeholder}>{shown}</Primitive.Value>
        <ChevronDown aria-hidden />
      </Primitive.Trigger>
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
          // Focus is given back a moment after the list closes: a key pressed by then may have
          // moved it on, to the field after the select.
          onCloseAutoFocus={(event) => {
            if (movedOn()) event.preventDefault();
          }}
          // The key that chose ends here: what has the keyboard next does not get it too.
          onKeyDown={(event) => {
            if (event.key === "Enter") event.preventDefault();
          }}
          position="popper"
          sideOffset={4}
          collisionPadding={8}
        >
          <HandOn chosen={chosen} button={button} handOn={handOn} />
          <Primitive.ScrollUpButton onPointerDown={focusList} className="ui-select__scroll">
            <ChevronUp size={16} aria-hidden />
          </Primitive.ScrollUpButton>
          <Primitive.Viewport
            className="ui-select__viewport"
            nonce={styleNonce()}
            onKeyDownCapture={optionActs}
            onKeyDown={optionActed}
            onPointerUpCapture={optionActs}
            onPointerUp={optionActed}
            onClickCapture={optionActs}
            onClick={optionActed}
          >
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
    </Primitive.Root>
  );
}
