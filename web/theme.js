// Runs in <head>, before paint: applies the saved page theme so a dark choice never flashes light.
try {
  var t = localStorage.getItem("gm-theme");
  if (t === "light" || t === "dark") document.documentElement.dataset.theme = t;
} catch (_) { /* private mode: follow the system */ }

if (!document.documentElement.dataset.theme) {
  document.documentElement.dataset.systemTheme = "true";
  document.documentElement.dataset.theme = matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}
