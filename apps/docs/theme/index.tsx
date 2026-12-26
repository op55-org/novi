import "@fontsource-variable/atkinson-hyperlegible-mono";
import "@fontsource-variable/atkinson-hyperlegible-next";
import "./index.css";

/**
 * The generator's own theme, with Novi's type and colors, and with the
 * parts it makes of plain boxes that only a mouse can use (the sidebar's
 * groups, the theme's switch, the search on a phone) made of controls a
 * keyboard and a screen reader can use too. The theme reads its parts
 * from here, so an export of the same name takes the place of its own.
 */
export * from "@rspress/core/theme-original";
export { Layout } from "./Layout.tsx";
export { SearchButton } from "./SearchButton.tsx";
export { Sidebar } from "./Sidebar.tsx";
export { SwitchAppearance } from "./SwitchAppearance.tsx";
