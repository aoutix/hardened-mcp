import { spawn as nodeSpawn } from "node:child_process";

/**
 * Telling the person at the machine that a call is waiting for them.
 *
 * A parked call is silent by default: the agent is told to wait, and the
 * person finds out when they notice the agent has stopped. One desktop
 * notification, carrying the command that releases the call, closes that gap.
 *
 * Everything here is best effort, and built so that it cannot be more than
 * that. No notifier installed, no display, a platform this does not know: the
 * call is still parked and still approvable, and the gateway carries on.
 *
 * The text shown comes partly from a tool name, which an upstream chose. So
 * it is never written into a script. Each platform's script is a constant;
 * the text travels beside it as an argument or an environment variable, where
 * the worst a hostile name can do is look odd in a notification.
 */

export interface ParkedNotice {
  readonly tool: string;
  readonly approvalId: string;
}

export interface NotificationCommand {
  readonly command: string;
  readonly args: readonly string[];
  /** Extra environment for the process, where the text is passed that way. */
  readonly env?: Readonly<Record<string, string>>;
}

const TITLE = "hmcp-gateway: approval needed";

/** One line, no control characters, short enough for a notification. */
function clean(text: string, max: number): string {
  // eslint-disable-next-line no-control-regex
  const flat = text.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/**
 * What is shown. The tool and the command, and deliberately not the
 * arguments: a notification is drawn over whatever else is on the screen.
 */
function bodyOf(notice: ParkedNotice): string {
  return (
    `Your AI is waiting for your OK: ${clean(notice.tool, 80)}. ` +
    `Open the hardened-mcp console, then Waiting for you.`
  );
}

const WINDOWS_SCRIPT = [
  "[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null",
  "$t = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02)",
  "$n = $t.GetElementsByTagName('text')",
  "$n.Item(0).AppendChild($t.CreateTextNode($env:HMCP_NOTIFY_TITLE)) | Out-Null",
  "$n.Item(1).AppendChild($t.CreateTextNode($env:HMCP_NOTIFY_BODY)) | Out-Null",
  "[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('hmcp-gateway').Show([Windows.UI.Notifications.ToastNotification]::new($t))"
].join("; ");

/** The command that shows the notification on this platform, or undefined where there is none. */
export function notificationCommand(platform: string, notice: ParkedNotice): NotificationCommand | undefined {
  const body = bodyOf(notice);
  switch (platform) {
    case "darwin":
      return {
        command: "osascript",
        // `on run argv` hands the trailing arguments to the script as data.
        args: [
          "-e",
          "on run argv",
          "-e",
          "display notification (item 1 of argv) with title (item 2 of argv)",
          "-e",
          "end run",
          body,
          TITLE
        ]
      };
    case "linux":
      return { command: "notify-send", args: ["--app-name=hmcp-gateway", TITLE, body] };
    case "win32":
      return {
        command: "powershell.exe",
        args: ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_SCRIPT],
        env: { HMCP_NOTIFY_TITLE: TITLE, HMCP_NOTIFY_BODY: body }
      };
    default:
      return undefined;
  }
}

export interface NotifierOptions {
  readonly platform?: string;
  /** Starts the command. Replaced in tests; must not be relied on to succeed. */
  readonly spawn?: (command: string, args: readonly string[], env?: Readonly<Record<string, string>>) => void;
  readonly now?: () => number;
  /** The shortest gap between two notifications. */
  readonly minIntervalMs?: number;
}

function spawnDetached(command: string, args: readonly string[], env?: Readonly<Record<string, string>>): void {
  const child = nodeSpawn(command, [...args], {
    stdio: "ignore",
    detached: true,
    env: { ...process.env, ...(env ?? {}) }
  });
  // A missing notifier is reported as an 'error' event, not a throw.
  child.on("error", () => undefined);
  child.unref();
}

/**
 * A function that announces a parked call.
 *
 * Throttled, because held calls come in bursts and a stack of notifications
 * is its own kind of noise: the first one already says how to see everything
 * that is waiting.
 */
export function createNotifier(options: NotifierOptions = {}): (notice: ParkedNotice) => void {
  const platform = options.platform ?? process.platform;
  const spawn = options.spawn ?? spawnDetached;
  const now = options.now ?? Date.now;
  const minInterval = options.minIntervalMs ?? 5000;
  let last = Number.NEGATIVE_INFINITY;

  return (notice) => {
    try {
      const command = notificationCommand(platform, notice);
      if (!command) return;
      if (now() - last < minInterval) return;
      last = now();
      spawn(command.command, command.args, command.env);
    } catch {
      /* best effort: the call is parked and approvable whether or not this worked */
    }
  };
}
