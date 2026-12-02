import { randomBytes } from "node:crypto";
import type { ServerResponse } from "node:http";

/**
 * The sign-in page a person sees when an AI app (claude.ai, ChatGPT) connects
 * to this gateway, and the plain error pages around it.
 *
 * Server-rendered HTML with no JavaScript at all. Everything an app or a
 * request chose is escaped before it is written, and the page loads nothing:
 * not the app's logo (`logo_uri` is never used), not a font, not a script.
 * What the page can do is pinned down by its Content-Security-Policy:
 *
 *   - `default-src 'none'`: nothing loads unless named below;
 *   - `style-src 'nonce-…'`: only the one style block written here, with a
 *     nonce made fresh for each response;
 *   - `form-action 'self' <where the app gets sent back>`: the form posts
 *     only to this gateway. The app's own address is named too because the
 *     answer to the form is a redirect there, and some browsers (Chrome)
 *     apply `form-action` to where a form submission is redirected as well;
 *     with `'self'` alone, Allow would be blocked at the last step. That
 *     address is one the policy already allows (it was checked before the
 *     page was drawn);
 *   - `frame-ancestors 'none'` (and `X-Frame-Options: DENY` for older
 *     browsers): no other site can show this page inside its own, which is
 *     what clickjacking needs;
 *   - `base-uri 'none'`: no `<base>` element can repoint the form.
 *
 * `Referrer-Policy` is `same-origin` here, not `no-referrer` like every other
 * answer from this gateway, and on purpose: under `no-referrer` a browser
 * sends `Origin: null` when the form is posted, and the decision endpoint
 * accepts only this gateway's own origin. `same-origin` still sends nothing
 * to any other site. The redirect back to the app is a separate response and
 * keeps `no-referrer`.
 */

/** What the page shows. Every string is escaped when written. */
export interface ConsentView {
  /** What the policy calls this toolbox (the gateway's `name`). */
  readonly toolboxName: string;
  /** Where the person is sent back to, as a host (with a port if it has one). */
  readonly redirectHost: string;
  /** True when that is this computer (a desktop app listening on localhost). */
  readonly redirectIsLoopback: boolean;
  /** The name the app gave itself when it registered, if any. Unverified. */
  readonly clientName: string | undefined;
  /** The sign-in page's id and form token, for the hidden fields. */
  readonly txId: string;
  readonly formToken: string;
  /** Where the form posts. */
  readonly action: string;
  /** Why the last try failed, in plain words, if it did. */
  readonly problem?: string | undefined;
}

/** A page that is only a message: an error before or after the sign-in. */
export interface MessageView {
  readonly title: string;
  readonly message: string;
}

/** The longest app name shown. Registration already caps it at 100. */
const MAX_SHOWN_NAME = 100;
/** Control, format (bidirectional overrides among them) and line/paragraph separators. */
const UNSHOWABLE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;

/** `&`, `<`, `>`, `"` and `'` as entities: safe in element text and in quoted attributes. */
export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * The app's name as the page may show it: characters that could reorder or
 * hide the text around it removed, then capped. Registration already does
 * this; it is done again here so the page does not depend on every way an
 * app can be recorded doing it.
 */
export function shownClientName(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const flat = raw.replace(UNSHOWABLE, "").replace(/\s+/g, " ").trim();
  if (flat === "") return undefined;
  return flat.length > MAX_SHOWN_NAME ? `${flat.slice(0, MAX_SHOWN_NAME - 1)}…` : flat;
}

const STYLE = `
  :root { color-scheme: light dark; --fg: #1d1d1f; --muted: #5b5b60; --bg: #f6f6f7; --card: #ffffff;
          --line: #d9d9de; --accent: #1f5fd6; --warn-bg: #fff4e5; --warn-fg: #7a4100; }
  @media (prefers-color-scheme: dark) {
    :root { --fg: #f2f2f3; --muted: #a8a8ae; --bg: #151517; --card: #1f1f22; --line: #3a3a3f;
            --accent: #6f9ff5; --warn-bg: #3a2a12; --warn-fg: #ffd49a; }
  }
  * { box-sizing: border-box; }
  body { margin: 0; background: var(--bg); color: var(--fg);
         font: 16px/1.5 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
  main { max-width: 34rem; margin: 2rem auto; padding: 0 1rem; }
  .card { background: var(--card); border: 1px solid var(--line); border-radius: 12px; padding: 1.5rem; }
  h1 { font-size: 1.35rem; margin: 0 0 .25rem; }
  .sub { color: var(--muted); margin: 0 0 1.25rem; }
  dl { margin: 0 0 1.25rem; }
  dt { font-weight: 600; margin-top: .9rem; }
  dd { margin: .15rem 0 0; }
  .note { color: var(--muted); font-size: .95rem; }
  .problem { background: var(--warn-bg); color: var(--warn-fg); border-radius: 8px; padding: .6rem .8rem; }
  label { display: block; font-weight: 600; margin-top: 1rem; }
  input[type=text] { width: 100%; font: 1.1rem/1.4 ui-monospace, SFMono-Regular, Menlo, monospace;
                     letter-spacing: .06em; padding: .55rem .7rem; margin-top: .35rem;
                     border: 1px solid var(--line); border-radius: 8px; background: var(--bg); color: var(--fg); }
  .buttons { display: flex; gap: .75rem; margin-top: 1.25rem; flex-wrap: wrap; }
  button { font: inherit; font-weight: 600; padding: .55rem 1.3rem; border-radius: 8px; cursor: pointer;
           border: 1px solid var(--line); background: var(--card); color: var(--fg); }
  button.allow { background: var(--accent); border-color: var(--accent); color: #fff; }
`;

function page(nonce: string, title: string, body: string): string {
  return (
    `<!doctype html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n` +
    `<meta name="viewport" content="width=device-width, initial-scale=1">\n` +
    `<title>${escapeHtml(title)}</title>\n<style nonce="${nonce}">${STYLE}</style>\n</head>\n` +
    `<body>\n<main>\n<div class="card">\n${body}\n</div>\n</main>\n</body>\n</html>\n`
  );
}

/** The consent page itself. */
export function renderConsentPage(nonce: string, view: ConsentView): string {
  const where = view.redirectIsLoopback
    ? `a program on this computer (<strong>${escapeHtml(view.redirectHost)}</strong>)`
    : `<strong>${escapeHtml(view.redirectHost)}</strong>`;
  const name = view.clientName
    ? `It calls itself “<bdi>${escapeHtml(view.clientName)}</bdi>”. The app chose that name itself; nobody has checked it.`
    : `It did not give a name.`;
  const problem = view.problem
    ? `<p class="problem" role="alert">${escapeHtml(view.problem)}</p>\n`
    : "";
  const body =
    `<h1>Connect an app to this toolbox</h1>\n` +
    `<p class="sub">Toolbox: ${escapeHtml(view.toolboxName)}</p>\n` +
    problem +
    `<dl>\n` +
    `<dt>Where you will go next</dt>\n` +
    `<dd>After you allow it, you'll be sent back to ${where}. This address was checked: it is the only place this sign-in can send you.</dd>\n` +
    `<dt>What the app calls itself</dt>\n` +
    `<dd>${name}</dd>\n` +
    `<dt>What it gets</dt>\n` +
    `<dd>It can use the tools this toolbox's rules allow. Every call it makes is recorded.</dd>\n` +
    `</dl>\n` +
    `<p class="note">Only allow this if you started connecting this app yourself, just now. If you did not, choose Deny.</p>\n` +
    `<form method="post" action="${escapeHtml(view.action)}">\n` +
    `<input type="hidden" name="tx" value="${escapeHtml(view.txId)}">\n` +
    `<input type="hidden" name="form_token" value="${escapeHtml(view.formToken)}">\n` +
    `<label for="connect_code">Connect code</label>\n` +
    `<p class="note">Ask the person who runs this toolbox for one. It looks like ABCDE-FGHJK-MNP, works once, and stops working 10 minutes after it was made.</p>\n` +
    `<input type="text" id="connect_code" name="connect_code" autocomplete="off" autocapitalize="characters" spellcheck="false" maxlength="64">\n` +
    `<div class="buttons">\n` +
    `<button type="submit" class="allow" name="decision" value="allow">Allow</button>\n` +
    `<button type="submit" name="decision" value="deny" formnovalidate>Deny</button>\n` +
    `</div>\n` +
    `</form>`;
  return page(nonce, "Connect an app to this toolbox", body);
}

/** A page with a message and nothing to do on it. */
export function renderMessagePage(nonce: string, view: MessageView): string {
  return page(nonce, view.title, `<h1>${escapeHtml(view.title)}</h1>\n<p>${escapeHtml(view.message)}</p>`);
}

/** A nonce for one response's style block. */
export function newNonce(): string {
  return randomBytes(16).toString("base64");
}

/**
 * Writes a page with the headers described at the top of this file.
 * `formTargets` are the origins the page's form may end up at besides this
 * gateway; with none, the page has no form and `form-action` is `'none'`.
 */
export function sendPage(
  res: ServerResponse,
  status: number,
  render: (nonce: string) => string,
  options: { readonly formTargets?: readonly string[]; readonly headers?: Readonly<Record<string, string>> } = {}
): void {
  const nonce = newNonce();
  const formAction =
    options.formTargets === undefined ? "'none'" : ["'self'", ...options.formTargets].join(" ");
  res.setHeader(
    "Content-Security-Policy",
    `default-src 'none'; style-src 'nonce-${nonce}'; form-action ${formAction}; frame-ancestors 'none'; base-uri 'none'`
  );
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("Referrer-Policy", options.formTargets === undefined ? "no-referrer" : "same-origin");
  for (const [name, value] of Object.entries(options.headers ?? {})) res.setHeader(name, value);
  const html = render(nonce);
  res.writeHead(status, { "Content-Type": "text/html; charset=utf-8", "Content-Length": Buffer.byteLength(html) });
  res.end(html);
}
