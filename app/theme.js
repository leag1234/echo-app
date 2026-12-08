// Theme and light/dark mode, plus the Appearance choices (accent colour, chat wallpaper, coloured or
// discreet bubbles, text size), applied before anything is drawn (loaded in <head>, after the styles).
// Stored on this device only (localStorage): readable before the encrypted store is unlocked.
// The app changes them through window.echoTheme.set(theme, mode) and window.echoTheme.look({...}).
(() => {
  const THEMES = ["prairie", "pop", "jardin", "terrasse"];
  const MODES = ["system", "light", "dark"];
  const DEFAULT = "prairie";
  const root = document.documentElement;
  const mq = matchMedia("(prefers-color-scheme: dark)");
  const ACCENTS = ["auto", "bleuet", "ocean", "lagon", "prairie", "moutarde", "abricot", "coquelicot", "framboise", "lavande", "ardoise"];
  const WALLS = ["auto", "prairie", "lagon", "abricot", "lavande", "aube", "ocean", "sable", "menthe", "none"];
  const THEME_WALL = { prairie: "prairie", jardin: "menthe", pop: "aube", terrasse: "abricot" }; // "auto"
  const TEXT = { s: "93.75%", m: "100%", l: "112.5%", xl: "125%" };
  let theme = DEFAULT, mode = "system";
  let look = { accent: "auto", wall: "auto", bubbles: "colored", text: "m" };
  try {
    const t = localStorage.getItem("echo-theme"), m = localStorage.getItem("echo-mode");
    if (THEMES.includes(t)) theme = t;
    if (MODES.includes(m)) mode = m;
    const l = JSON.parse(localStorage.getItem("echo-look") || "{}");
    if (ACCENTS.includes(l.accent)) look.accent = l.accent;
    if (WALLS.includes(l.wall)) look.wall = l.wall;
    if (l.bubbles === "plain") look.bubbles = "plain";
    if (l.text in TEXT) look.text = l.text;
  } catch {}
  function apply() {
    const scheme = mode === "system" ? (mq.matches ? "dark" : "light") : mode;
    root.dataset.theme = theme;
    root.dataset.scheme = scheme;
    root.classList.toggle("scheme-dark", scheme === "dark");
    root.classList.toggle("scheme-light", scheme !== "dark");
    const wall = look.wall === "auto" ? THEME_WALL[theme] : look.wall;
    if (look.accent === "auto") delete root.dataset.accent; else root.dataset.accent = look.accent;
    if (wall && wall !== "none") root.dataset.wall = wall; else delete root.dataset.wall;
    if (look.bubbles === "plain") root.dataset.bubbles = "plain"; else delete root.dataset.bubbles;
    root.style.fontSize = TEXT[look.text];
    const bar = getComputedStyle(root).getPropertyValue("--bar").trim();
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta && bar) meta.setAttribute("content", bar);
  }
  mq.addEventListener?.("change", () => { if (mode === "system") apply(); });
  window.echoTheme = {
    THEMES, MODES, DEFAULT, ACCENTS, WALLS, TEXT,
    get: () => ({ theme, mode, ...look }),
    look(next) {
      look = { ...look, ...next };
      try { localStorage.setItem("echo-look", JSON.stringify(look)); } catch {}
      apply();
    },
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
