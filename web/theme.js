// Runs before the page draws, so it never flashes in the wrong theme.
try {
  document.documentElement.dataset.theme = localStorage.getItem("helal.theme") === "bright" ? "bright" : "dark";
} catch (_) {
  document.documentElement.dataset.theme = "dark";
}
