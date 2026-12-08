/**
 * Synchronous pre-paint theme boot loader.
 * Loaded externally from <head> so CSP `script-src 'self'` needs zero `'unsafe-inline'`,
 * while eliminating any Dark/Light Flash of Unstyled Content (FOUC) on reload.
 */
(function () {
  try {
    var pref = localStorage.getItem("hydra_theme_pref") || "dark";
    var resolved = pref;
    if (pref === "system") {
      resolved =
        window.matchMedia && window.matchMedia("(prefers-color-scheme: light)").matches
          ? "light"
          : "dark";
    }
    if (resolved !== "light" && resolved !== "dark") {
      resolved = "dark";
    }
    document.documentElement.setAttribute("data-theme", resolved);
    document.documentElement.setAttribute("data-theme-pref", pref);
  } catch (_) {
    document.documentElement.setAttribute("data-theme", "dark");
  }
})();
