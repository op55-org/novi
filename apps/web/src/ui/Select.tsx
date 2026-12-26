import "./floating.css";
import "./input.css";
import "./Select.css";
import { Check, ChevronDown, ChevronUp } from "lucide-react";
import { Select as Primitive } from "radix-ui";
import {
  type ReactNode,
  type PointerEvent as ReactPointerEvent,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { cx } from "./cx.ts";
import { useEscape } from "./escape.ts";
import { useFieldControl } from "./Field.tsx";
import { useFloatingContainer } from "./floating.tsx";
import { movedOn } from "./returnFocus.ts";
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

function optionAt(target: EventTarget | null) {
  return target instanceof Element ? target.closest('[role="option"]') : null;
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
  const content = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const change = (next: boolean) => {
    setOpen(next);
    if (!next) released.current.clear();
  };
  const list = useEscape(() => change(false), content);
  const held = useRef(new Map<number, AbortController>());
  const released = useRef(new Map<number, Element>());
  useEffect(() => {
    const watches = held.current;
    return () => {
      for (const watch of watches.values()) watch.abort();
    };
  }, []);

  // Either arrow or the whole popup can disappear before release. Follow
  // the press on its document for exactly as long as that pointer is down.
  function focusList(event: ReactPointerEvent<HTMLDivElement>) {
    const { pointerId } = event;
    const owner = event.currentTarget.ownerDocument;
    const watch = new AbortController();
    const options = { capture: true, signal: watch.signal };
    held.current.set(pointerId, watch);
    const end = (other: PointerEvent) => {
      if (other.pointerId !== pointerId) return false;
      watch.abort();
      held.current.delete(pointerId);
      return true;
    };
    owner.addEventListener("pointerdown", end, options);
    owner.addEventListener("pointercancel", end, options);
    owner.addEventListener(
      "pointerup",
      (up) => {
        if (!end(up)) return;
        const item = optionAt(up.target);
        if (!item || !content.current?.contains(item)) return;
        released.current.set(pointerId, item);
        up.stopPropagation();
      },
      options,
    );
    // Mounting the opposite arrow brings a focused option back into view.
    event.currentTarget.closest<HTMLElement>('[role="listbox"]')?.focus({ preventScroll: true });
  }

  return (
    <Primitive.Root
      value={value ?? undefined}
      onValueChange={onValueChange}
      open={open}
      onOpenChange={change}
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
            ref={list}
            className="ui-floating ui-select__content"
            onPointerDownCapture={(event) => {
              // A cancelled click must never consume a fresh tap.
              const item = optionAt(event.target);
              for (const [id, prior] of released.current)
                if (id === event.pointerId || prior === item) released.current.delete(id);
            }}
            onClickCapture={(event) => {
              if (!event.detail) return;
              const click = event.nativeEvent;
              // MouseEvent compatibility clicks lack an id. Match the released
              // option, even if another pointer lifted elsewhere in between.
              const id =
                "pointerId" in click && typeof click.pointerId === "number" && click.pointerId > 0
                  ? click.pointerId
                  : [...released.current].find(([, item]) => item === optionAt(click.target))?.[0];
              if (id !== undefined && released.current.delete(id)) event.stopPropagation();
            }}
            // Focus is given back a moment after the list closes: a key pressed by then may have
            // moved it on, to the field after the select.
            onCloseAutoFocus={(event) => {
              if (movedOn()) event.preventDefault();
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
