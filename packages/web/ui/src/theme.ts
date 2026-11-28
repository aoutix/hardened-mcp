import { useCallback, useEffect, useState } from "react";

/**
 * Light, dark, or whatever the system says, as a browser-local preference.
 *
 * Stored in `localStorage` rather than on the server: it says how this person
 * likes to look at the console, not anything about the gateway, and it must
 * never travel with a configuration. A browser that refuses storage still
 * switches; the choice simply does not survive the reload.
 *
 * The palette lives entirely in `styles.css`, hanging off `html[data-theme]`.
 * The attribute is always the *resolved* theme ("light" or "dark"), so CSS never
 * has to know about "system".
 */
export type Theme = "light" | "dark";
export type ThemeMode = Theme | "system";

const KEY = "hmcp.theme";
const QUERY = "(prefers-color-scheme: dark)";

function storedMode(): ThemeMode {
  try {
    const value = localStorage.getItem(KEY);
    return value === "light" || value === "dark" ? value : "system";
  } catch {
    return "system";
  }
}

function system(): Theme {
  try {
    return matchMedia(QUERY).matches ? "dark" : "light";
  } catch {
    return "light";
  }
}

const resolve = (mode: ThemeMode): Theme => (mode === "system" ? system() : mode);

const apply = (theme: Theme) => {
  document.documentElement.dataset["theme"] = theme;
};

/*
 * Every mounted hook shares one mode, so a toggle in the top bar and the
 * selector on the settings page never disagree.
 */
const listeners = new Set<(m: ThemeMode) => void>();

/**
 * Called from the entry module, before the first render.
 *
 * The CSP is `script-src 'self'`, so there is no inline script in `<head>` to
 * beat the flash. This runs during module evaluation instead, ahead of React's
 * first paint; the media query in `styles.css` covers the canvas before it.
 */
export function initTheme(): Theme {
  const theme = resolve(storedMode());
  apply(theme);
  return theme;
}

/** Set and persist the mode; "system" clears the stored choice. */
export function setThemeMode(mode: ThemeMode): void {
  try {
    if (mode === "system") localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, mode);
  } catch {
    /* a session without storage switches for as long as it lasts */
  }
  apply(resolve(mode));
  for (const fn of listeners) fn(mode);
}

/**
 * The current theme and mode.
 *
 * `toggle` flips the resolved theme and pins it, which ends following the
 * system: at that point the reader has said what they want. `following` is kept
 * for the old components, which read it.
 */
export function useTheme(): {
  theme: Theme;
  mode: ThemeMode;
  following: boolean;
  setMode: (mode: ThemeMode) => void;
  toggle: () => void;
} {
  const [mode, setModeState] = useState<ThemeMode>(storedMode);
  const [theme, setTheme] = useState<Theme>(() => resolve(mode));

  useEffect(() => {
    listeners.add(setModeState);
    return () => {
      listeners.delete(setModeState);
    };
  }, []);

  useEffect(() => {
    const next = resolve(mode);
    setTheme(next);
    apply(next);
    if (mode !== "system") return;
    // While following the system, a machine that switches at sunset takes the
    // console with it rather than stranding it in the palette it loaded in.
    let media: MediaQueryList;
    try {
      media = matchMedia(QUERY);
    } catch {
      return;
    }
    const onChange = (e: MediaQueryListEvent) => {
      const t: Theme = e.matches ? "dark" : "light";
      setTheme(t);
      apply(t);
    };
    media.addEventListener("change", onChange);
    return () => media.removeEventListener("change", onChange);
  }, [mode]);

  const toggle = useCallback(() => setThemeMode(theme === "dark" ? "light" : "dark"), [theme]);

  return { theme, mode, following: mode === "system", setMode: setThemeMode, toggle };
}
