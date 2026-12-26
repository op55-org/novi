// What the page does before the app's own code is here. A file, not inline:
// the content security policy forbids inline scripts.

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

// Asks who is signed in while the app's code is on its way: every page opens
// on that answer. The app's first request for it takes this one
// (src/api/api.ts), which also says so when it failed.
//
// Another tab can sign out, or sign someone else in, before the app is here to
// hear of it. So the page listens before it asks, on the channel the app then
// goes on with (src/app/tabs.ts): whatever another tab tells, this answer is
// thrown away and the app asks for itself. It also does where the browser has
// no such channel.
if (typeof BroadcastChannel === "function") {
  window.noviTabs = new BroadcastChannel("novi.session");
  window.noviTabs.addEventListener("message", () => {
    window.noviStatus = undefined;
  });
  window.noviStatus = fetch("/api/v1/auth/status", {
    headers: { Accept: "application/json" },
    credentials: "same-origin",
  });
  window.noviStatus.catch(() => {});
}
