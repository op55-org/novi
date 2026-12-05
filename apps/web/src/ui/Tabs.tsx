import "./Tabs.css";
import { Tabs as Primitive } from "radix-ui";
import type { ReactNode } from "react";
import { cx } from "./cx.ts";

export interface TabsProps {
  value: string;
  onValueChange: (value: string) => void;
  children: ReactNode;
  className?: string;
}

/** Views of one thing, one shown at a time. Arrow keys move between tabs. */
export function Tabs({ value, onValueChange, children, className }: TabsProps) {
  return (
    <Primitive.Root value={value} onValueChange={onValueChange} className={className}>
      {children}
    </Primitive.Root>
  );
}

/** The row of tabs. `label` names the set for assistive technology. */
export function TabList({
  label,
  children,
  className,
}: {
  label: string;
  children: ReactNode;
  className?: string;
}) {
  return (
    <Primitive.List aria-label={label} className={cx("ui-tabs__list", className)}>
      {children}
    </Primitive.List>
  );
}

export function Tab({
  value,
  icon,
  disabled,
  children,
}: {
  value: string;
  icon?: ReactNode;
  disabled?: boolean;
  children: ReactNode;
}) {
  return (
    <Primitive.Trigger value={value} disabled={disabled} className="ui-tabs__tab">
      {icon}
      {children}
    </Primitive.Trigger>
  );
}

export function TabPanel({
  value,
  children,
  className,
}: {
  value: string;
  children: ReactNode;
  className?: string;
}) {
  return (
    <Primitive.Content value={value} className={cx("ui-tabs__panel", className)}>
      {children}
    </Primitive.Content>
  );
}
