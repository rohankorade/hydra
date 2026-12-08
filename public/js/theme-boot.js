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

    var rawSize = parseInt(localStorage.getItem("hydra_text_size_px") || "14", 10);
    if (isNaN(rawSize)) rawSize = 14;
    var clampedSize = Math.max(10, Math.min(24, Math.round(rawSize / 2) * 2));
    document.documentElement.style.setProperty("--app-text-size", clampedSize + "px");
    document.documentElement.setAttribute("data-text-size", String(clampedSize));
  } catch (_) {
    document.documentElement.setAttribute("data-theme", "dark");
    document.documentElement.style.setProperty("--app-text-size", "14px");
  }
})();
