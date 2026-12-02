import { $ } from "./dom.js";

/** Shows the page in `value` (system, light or dark) and returns the theme
 * that took effect, which is "system" for anything unrecognised. */
export function applyTheme(value) {
  const theme = ["light", "dark"].includes(value) ? value : "system";
  document.documentElement.dataset.theme = theme;
  // Browser chrome follows the chosen palette, not only the system one.
  for (const meta of document.querySelectorAll('meta[name="theme-color"]')) {
    const scheme = meta.dataset.scheme;
    meta.media =
      theme === "system"
        ? `(prefers-color-scheme: ${scheme})`
        : theme === scheme
          ? "all"
          : "not all";
  }
  for (const option of ["system", "light", "dark"]) {
    $("theme-" + option).setAttribute("aria-pressed", String(theme === option));
  }
  return theme;
}
