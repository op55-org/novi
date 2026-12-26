import { ThemeContext } from "@rspress/core/runtime";
import { IconMoon, IconSun, SvgWrapper } from "@rspress/core/theme-original";
import { useContext } from "react";

/** Changes between the light and the dark theme. Until it is used, the site follows the reader's system. */
export function SwitchAppearance({ onClick }: { onClick?: () => void }) {
  const { theme, setTheme } = useContext(ThemeContext);
  return (
    <button
      type="button"
      className="docs-appearance"
      onClick={() => {
        setTheme?.(theme === "dark" ? "light" : "dark");
        onClick?.();
      }}
    >
      <span className="docs-hidden">Change between light and dark</span>
      <SvgWrapper className="docs-appearance__light" icon={IconSun} aria-hidden="true" />
      <SvgWrapper className="docs-appearance__dark" icon={IconMoon} aria-hidden="true" />
    </button>
  );
}
