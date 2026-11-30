import type { ConnectAppConnected, ConnectAppInfo, ConnectAppServer, ConnectAppToolbox } from "../../api/connect";
import { plain, sentence } from "./words";

/*
 * Plain words for "Connect your AI app" in one click: the app picker and the
 * screen after it. Kept apart from the components so the copy test reads
 * every sentence here (no "gateway", "upstream" or "tenant" on screen), and
 * so the counts and choices can be checked without a browser.
 */

export const PICKER_TITLE = "Connect your AI app";

export const PICKER_LEAD =
  "Pick the AI app you use. The servers it already has move into your toolbox, so every call they make is written down " +
  "under Activity. A copy of the app's old settings is kept, so you can undo it.";

/** Where the older "Undo connection" button is: the same words as the console's own messages. */
export const OLDER_UNDO = `"Undo connection" under Advanced in Connect your AI app`;

/** Claude Code's card: recording what it does by itself. */
export const GUARD_LABEL = "Also record what Claude Code does by itself (reading and editing files, running commands)";

/**
 * What ticking that box means, for the toolbox it would use. A toolbox that
 * protects applies its rules to these too, so "nothing is blocked" is said
 * only while it watches. A toolbox not made yet starts by watching.
 */
export function guardHelp(toolbox: Pick<ConnectAppToolbox, "mode"> | null): string {
  if (toolbox?.mode === "protecting") {
    return (
      "Your toolbox is protecting you, so these follow its rules: looking runs, but editing files and running commands wait " +
      "for your OK here, and are refused if nobody answers within 2 minutes. Tools you switched off are blocked."
    );
  }
  // A toolbox whose mode couldn't be read: say what its rules mean either way, rather than guess.
  if (toolbox && toolbox.mode !== "watching") {
    return (
      "These follow your toolbox's rules: while it only watches, they are written down and nothing is blocked; once it " +
      "protects you, editing files and running commands wait for your OK here. Tools you switched off stay off either way."
    );
  }
  // No toolbox yet (a new one starts only watching), or one that is only watching.
  return (
    "Written down only, nothing is blocked. Once you turn on protection, these will wait for your OK here, like other changes. " +
    "Two things apply even now: tools you switched off stay off, and a change to Claude Code's own settings or this console's " +
    "files waits for your OK."
  );
}

export const NOT_INSTALLED = "Not on this computer";
export const CLOUD_TITLE = "Can't be connected from here";
export const NO_APPS_TITLE = "No AI app was found on this computer.";
export const NO_APPS_BODY = "Install one of these, open it once, then come back here and press Check again.";

export const ADVANCED_TITLE = "Advanced";
export const ADVANCED_HINT =
  "For one project folder only, a different toolbox, Roo Code, or adding your toolbox to an app without moving its servers.";

/** "1 server", "3 servers". */
export function count(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** Which of an app's servers one click moves, and which stay. */
export function planOf(app: Pick<ConnectAppInfo, "servers">): { moving: ConnectAppServer[]; staying: ConnectAppServer[] } {
  return { moving: app.servers.filter((s) => s.auto), staying: app.servers.filter((s) => !s.auto) };
}

/** The card's count line: "3 servers will move into your toolbox · 2 stay". */
export function planLine(app: Pick<ConnectAppInfo, "servers" | "connected">): string {
  const { moving, staying } = planOf(app);
  if (app.servers.length === 0) return app.connected ? "It is connected to your toolbox." : "It has no servers yet.";
  if (moving.length === 0) {
    const all = app.connected ? "Nothing more to move into your toolbox" : "No servers can move into your toolbox yet";
    return `${all} · ${count(staying.length, "server")} ${staying.length === 1 ? "stays" : "stay"}`;
  }
  const lead = `${count(moving.length, "server")} will move into your toolbox`;
  return staying.length > 0 ? `${lead} · ${staying.length} ${staying.length === 1 ? "stays" : "stay"}` : lead;
}

/** Why one server stays where it is, as a sentence. */
export function stayWhy(s: Pick<ConnectAppServer, "why" | "reason">): string {
  return sentence(plain(s.why ?? s.reason ?? "It can't be brought in."));
}

/** Said on the card when the app looks open. */
export function quitHint(app: string): string {
  return `${app} is open. Quit it completely first, so it doesn't write its old list of servers back.`;
}

/** Said on the card when the app is connected in a way one click can't build on. */
export function connectionNote(kind: ConnectAppInfo["connection"]): string | null {
  if (kind === "adopt") return `It was connected the older way. Use ${OLDER_UNDO}, then connect it again here.`;
  if (kind === "entry-missing" || kind === "toolbox-missing") {
    return `Its connection from this console no longer works. Use ${OLDER_UNDO}, then connect it again here.`;
  }
  return null;
}

/** Said on the other cards while one app is connecting, so a greyed-out button isn't a mystery. */
export function waitFor(app: string): string {
  return `Wait for ${app} to finish connecting.`;
}

export function undoLabel(app: string): string {
  return `Undo connecting ${app}`;
}

export function connectLabel(app: string, connected: boolean, outdated = false): string {
  if (connected && outdated) return `Update ${app}`;
  return connected ? `Connect ${app} again` : `Connect ${app}`;
}

/** On the card, when the app starts an older copy of the toolbox than this one. */
export function outdatedLine(app: string, o: { runs: string; current: string }): string {
  if (o.runs === o.current) return `${app} starts your toolbox in an older way. Update it so it uses ${o.current}.`;
  return `${app} runs an older copy of your toolbox (${o.runs}). Update it so it uses ${o.current}.`;
}

/** After the click, when the app's entry was moved to this copy of the toolbox. How to restart it follows, in the app's own words. */
export function refreshedLine(app: string, r: { to: string }): string {
  return `${app} now uses ${r.to}.`;
}

/** Confirming a toolbox that already has servers of its own. */
export function confirmLabel(toolbox: string): string {
  return `Use ${toolbox}`;
}

export function confirmWhy(app: string, toolbox: { label: string; servers: readonly string[] }): string {
  const has = toolbox.servers.length > 0 ? `already has ${toolbox.servers.join(", ")}` : "already has servers of its own";
  return `${app}'s servers would go into ${toolbox.label}, which ${has}. ${app} would be able to use those too.`;
}

/* ------------------------------------------------------- after the click */

export function resultTitle(r: Pick<ConnectAppConnected, "alreadyConnected" | "imported" | "takenOut" | "refreshed">, app: string): string {
  if (r.alreadyConnected && r.imported.length === 0 && r.takenOut.length === 0) return r.refreshed ? `Updated ${app}` : `${app} was already connected`;
  return `Connected ${app}`;
}

/** "5 servers will go through My toolbox once you restart Claude Desktop (42 tools):" */
export function movedLine(r: Pick<ConnectAppConnected, "imported" | "toolCount" | "toolbox">, app: string): string {
  const n = r.imported.length;
  if (n === 0) return "No new servers moved this time.";
  return `${count(n, "server")} will go through ${r.toolbox.label} once you restart ${app} (${count(r.toolCount, "tool")}):`;
}

export function takenOutLine(app: string, names: readonly string[]): string {
  const one = names.length === 1;
  return `Already in your toolbox, so ${app}'s own ${one ? "copy was" : "copies were"} taken out: ${names.join(", ")}.`;
}

export function leftTitle(app: string): string {
  return `Left in ${app}, outside your toolbox (not recorded)`;
}

export const HOSTS_TITLE = "Web addresses your toolbox may now reach";
export const HOSTS_WHY = "The servers you moved live at these addresses, so your toolbox was allowed to connect to them.";

export function stepsLeftTitle(n: number): string {
  return n === 1 ? "1 step left" : `${n} steps left`;
}

export function switchOffTitle(name: string): string {
  return `Switch off “${name}” in Claude Desktop`;
}

export const NOT_RECORDED_TITLE = "Not recorded";
export const GUARD_ON_LINE = "Claude Code's own actions (reading and editing files, running commands, opening web pages) are recorded too.";
export const GUARD_REMOVED_LINE = "Claude Code's own actions are no longer recorded.";

export function watchingLine(enforcement: "enforce" | "observe" | null | undefined): string | null {
  if (enforcement === "observe") return "Watching only: everything runs and is written down.";
  if (enforcement === "enforce") return "Protecting: changes ask you first, and everything is written down.";
  return null;
}

export function otherAppsLine(apps: readonly string[]): string {
  return `${apps.join(" and ")} also ${apps.length === 1 ? "uses" : "use"} this toolbox, so ${apps.length === 1 ? "it gets" : "they get"} these servers too.`;
}

export const REVIEW_TITLE = "Some servers need your OK before they can move";

/** No toolbox, and nothing came in: either the app has no servers, or none of them could move (`left` says why). */
export function needsServerTitle(app: string, anyLeft: boolean): string {
  return anyLeft ? `${app} wasn't connected` : `${app} has no servers to bring in yet`;
}

export function needsServerBody(app: string, anyLeft: boolean): string {
  if (anyLeft) {
    return (
      `None of ${app}'s servers could be brought in. Nothing was changed. The list below says why. ` +
      `You can add a server instead: that makes your toolbox, and then you can connect ${app} to it.`
    );
  }
  return `Nothing was changed. Add a server first: that makes your toolbox. Then connect ${app} to it.`;
}

/** After Undo: the app disconnected, or (connected before this click) still connected with its servers back. */
export function undoneTitle(app: string, disconnected: boolean): string {
  return disconnected ? `${app} is back as it was` : `Undone: ${app} stays connected to your toolbox, as it was before`;
}

export function undoneLine(u: { restored: readonly string[]; toolboxDeleted: boolean }): string {
  const back = u.restored.length > 0 ? `Put back in the app: ${u.restored.join(", ")}.` : "";
  const gone = u.toolboxDeleted ? " The toolbox made for it was removed." : "";
  return `${back}${gone}`.trim() || "Nothing else needed putting back.";
}

export function removedLine(names: readonly string[]): string {
  return `Taken out of your toolbox: ${names.join(", ")}.`;
}

export function keptLine(names: readonly string[]): string {
  return `Still in your toolbox: ${names.join(", ")}.`;
}

/* ----------------------------------------------------------- Tools page */

/** The app a "See tools" link came from, by its id, for the Tools page's banner. */
const APP_NAMES: Record<string, string> = {
  "claude-desktop": "Claude Desktop",
  "claude-code": "Claude Code",
  cursor: "Cursor",
  vscode: "VS Code",
  codex: "Codex or the ChatGPT desktop app",
  "copilot-cli": "GitHub Copilot CLI",
  antigravity: "Antigravity",
  devin: "Devin",
  junie: "Junie",
  windsurf: "Windsurf"
};

export function appNameFor(id: string | null | undefined): string {
  return (id && APP_NAMES[id]) || "your AI app";
}

export const PROVISIONAL_TITLE = "Tools found when you connected";

export function provisionalBanner(app: string): string {
  return `Restart ${app} so it starts using your toolbox. Then you can turn tools on or off here.`;
}

export const PROVISIONAL_EFFECT: Record<"read" | "write" | "destructive" | "unknown", string> = {
  read: "Looks at things",
  write: "Makes changes",
  destructive: "Deletes things",
  unknown: "We're not sure what it does"
};

/** What a tool found in the test would do, with "would" while the toolbox only watches. */
export function provisionalStatus(verdict: "run" | "ask" | "blocked", watching: boolean): string {
  if (verdict === "run") return "Runs";
  if (verdict === "ask") return watching ? "Would ask you first" : "Asks you first";
  return watching ? "Would be blocked" : "Blocked";
}
