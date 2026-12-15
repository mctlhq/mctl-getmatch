// Runs in <head>, before paint: the page theme follows the system, live on change.
(function () {
  var dark = matchMedia("(prefers-color-scheme: dark)");
  function apply() { document.documentElement.dataset.theme = dark.matches ? "dark" : "light"; }
  dark.addEventListener("change", apply);
  apply();
})();
