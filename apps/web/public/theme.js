// Applies the theme a person chose (light or dark) before the first paint, so
// the page never flashes the other one. "system", or nothing stored, leaves
// the root element alone and the stylesheet follows the system setting.
// The key and values are those of src/app/theme.ts.
try {
  const theme = window.localStorage.getItem("novi.theme");
  if (theme === "light" || theme === "dark") document.documentElement.dataset.theme = theme;
} catch {
  // Storage can be unavailable (private windows, blocked cookies): follow the system.
}
