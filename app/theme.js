// Theme and light/dark mode, applied before anything is drawn (loaded in <head>, after the styles).
// Stored on this device only (localStorage): readable before the encrypted store is unlocked.
// The app changes them through window.echoTheme.set(theme, mode).
(() => {
  const THEMES = ["prairie", "pop", "jardin", "terrasse"];
  const MODES = ["system", "light", "dark"];
  const DEFAULT = "prairie";
  const root = document.documentElement;
  const mq = matchMedia("(prefers-color-scheme: dark)");
  let theme = DEFAULT, mode = "system";
  try {
    const t = localStorage.getItem("echo-theme"), m = localStorage.getItem("echo-mode");
    if (THEMES.includes(t)) theme = t;
    if (MODES.includes(m)) mode = m;
  } catch {}
  function apply() {
    const scheme = mode === "system" ? (mq.matches ? "dark" : "light") : mode;
    root.dataset.theme = theme;
    root.dataset.scheme = scheme;
    root.classList.toggle("scheme-dark", scheme === "dark");
    root.classList.toggle("scheme-light", scheme !== "dark");
    const bar = getComputedStyle(root).getPropertyValue("--bar").trim();
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta && bar) meta.setAttribute("content", bar);
  }
  mq.addEventListener?.("change", () => { if (mode === "system") apply(); });
  window.echoTheme = {
    THEMES, MODES, DEFAULT,
    get: () => ({ theme, mode }),
    set(nextTheme = theme, nextMode = mode) {
      theme = THEMES.includes(nextTheme) ? nextTheme : DEFAULT;
      mode = MODES.includes(nextMode) ? nextMode : "system";
      try { localStorage.setItem("echo-theme", theme); localStorage.setItem("echo-mode", mode); } catch {}
      // Cross-fade the colours, then remove the transitions again (they would slow everything else).
      root.classList.add("theming");
      apply();
      clearTimeout(this.timer);
      this.timer = setTimeout(() => root.classList.remove("theming"), 320);
    },
  };
  apply();
  // Chrome says "this site can be installed" early, often before the app has loaded: keep the event
  // so that Echo's Install button can open the browser's own install dialog.
  addEventListener("beforeinstallprompt", (e) => { e.preventDefault(); window.echoInstallPrompt = e; dispatchEvent(new Event("echo-installable")); });
  addEventListener("appinstalled", () => { window.echoInstallPrompt = null; });
})();
