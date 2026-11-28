import { lazy, type ComponentType } from "react";
import type { IconName } from "../kit";
import { HomePage } from "../pages/Home";

// Home loads with the console; every other page is fetched when it is first opened, keeping the first download small (R1).
const ActivityPage = lazy(() => import("../pages/Activity").then((m) => ({ default: m.ActivityPage })));
const ApprovalsPage = lazy(() => import("../pages/Approvals").then((m) => ({ default: m.ApprovalsPage })));
const ConnectionsPage = lazy(() => import("../pages/Connections").then((m) => ({ default: m.ConnectionsPage })));
const PreApprovalsPage = lazy(() => import("../pages/PreApprovals").then((m) => ({ default: m.PreApprovalsPage })));
const ProtectionPage = lazy(() => import("../pages/Protection").then((m) => ({ default: m.ProtectionPage })));
const SafetyPage = lazy(() => import("../pages/Safety").then((m) => ({ default: m.SafetyPage })));
const SettingsPage = lazy(() => import("../pages/Settings").then((m) => ({ default: m.SettingsPage })));
const SuggestionsPage = lazy(() => import("../pages/Suggestions").then((m) => ({ default: m.SuggestionsPage })));
const ToolsPage = lazy(() => import("../pages/Tools").then((m) => ({ default: m.ToolsPage })));

export interface Route {
  path: string;
  title: string;
  icon: IconName;
  section: "menu" | "setup";
  page: ComponentType;
  /**
   * Whether the page is about one gateway. Scoped pages are shown only with a
   * gateway selected, and links to them carry `?server=` and `?tenant=`.
   */
  scoped: boolean;
  /** Which sidebar count this route shows. */
  badge?: "pending" | "high";
}

/**
 * Paths rather than tab state, and `<a href>` rather than buttons, so every
 * view has a URL that can be bookmarked and pasted.
 */
export const ROUTES: readonly Route[] = [
  { path: "/", title: "Home", icon: "home", section: "menu", page: HomePage, scoped: true },
  { path: "/approvals", title: "Waiting for you", icon: "clock", section: "menu", page: ApprovalsPage, scoped: true, badge: "pending" },
  { path: "/tools", title: "Tools", icon: "tool", section: "menu", page: ToolsPage, scoped: true },
  { path: "/activity", title: "Activity", icon: "activity", section: "menu", page: ActivityPage, scoped: true },
  { path: "/safety", title: "Safety check", icon: "shield-check", section: "menu", page: SafetyPage, scoped: true, badge: "high" },
  { path: "/pre-approvals", title: "Pre-approvals", icon: "key", section: "setup", page: PreApprovalsPage, scoped: true },
  { path: "/suggestions", title: "Suggestions", icon: "lightbulb", section: "setup", page: SuggestionsPage, scoped: true },
  { path: "/protection", title: "Protection settings", icon: "sliders", section: "setup", page: ProtectionPage, scoped: true },
  { path: "/connections", title: "Connections", icon: "plug", section: "setup", page: ConnectionsPage, scoped: false },
  { path: "/settings", title: "Settings & help", icon: "settings", section: "setup", page: SettingsPage, scoped: false }
];

/** Old console paths, kept working for bookmarks. */
export const REDIRECTS: Readonly<Record<string, string>> = {
  "/functions": "/tools",
  "/audit": "/activity",
  "/findings": "/safety",
  "/policy": "/protection",
  "/servers": "/connections",
  "/overview": "/"
};

/** The route for a path; unknown paths land on Home (the server serves index.html for anything). */
export function routeFor(path: string): Route {
  const clean = path.length > 1 ? path.replace(/\/+$/, "") : path;
  return ROUTES.find((r) => r.path === clean) ?? ROUTES[0]!;
}
