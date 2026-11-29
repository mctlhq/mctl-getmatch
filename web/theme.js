// Runs in <head>, before paint: applies the saved page theme so a dark choice never flashes light.
try {
  var t = localStorage.getItem("gm-theme");
  if (t === "light" || t === "dark") document.documentElement.dataset.theme = t;
} catch (_) { /* private mode: follow the system */ }
