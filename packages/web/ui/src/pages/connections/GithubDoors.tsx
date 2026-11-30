import { useState } from "react";
import { githubApi, type GithubCheck, type GithubDoor, type GithubServer } from "../../api/github";
import { Banner, Button, Card, Checkbox, Icon, LinkButton, Pill, useResource, useToast } from "../../kit";
import { idWorthShowing } from "../../lib/server-name";
import { useServerName } from "../../shell/PageContext";
import { errorText } from "./words";
import {
  CHANGES_ON_LINE,
  GITHUB_CARD_INTRO,
  GITHUB_CARD_TITLE,
  HONEST_NOTE,
  ONCE_SWITCHED_LINE,
  ORG_NOTE,
  READONLY_LINE,
  SWITCH_OFF,
  SWITCH_ON,
  changesLine,
  doorPill
} from "./github-words";

/**
 * The other ways a change could reach GitHub without hmcp asking first, and
 * what to do about each. Shown only when a toolbox has a GitHub server: for
 * anyone else it would be a list of worries about a service they don't use.
 */
export function GithubDoorsCard() {
  const toast = useToast();
  const res = useResource(() => githubApi.doors(), []);
  const [busy, setBusy] = useState<string | null>(null);
  const [checks, setChecks] = useState<Record<string, GithubCheck>>({});
  const d = res.data;
  if (!d || d.servers.length === 0) return null;

  const run = (key: string, task: () => Promise<unknown>, done: string) => {
    setBusy(key);
    task()
      .then(() => {
        toast.show("ok", done);
        res.reload();
      })
      .catch((err) => toast.show("bad", errorText(err)))
      .finally(() => setBusy(null));
  };

  return (
    <Card title={GITHUB_CARD_TITLE}>
      <div className="flex flex-col gap-4">
        <p className="text-[14px] text-muted">{GITHUB_CARD_INTRO}</p>

        {d.servers.map((s) => (
          <ServerRow
            key={`${s.gatewayId}/${s.upstream}`}
            server={s}
            busy={busy}
            check={checks[`${s.gatewayId}/${s.upstream}`] ?? null}
            onSwitch={(allow) => {
              setBusy(`switch:${s.upstream}`);
              githubApi
                .setChanges(s, allow)
                .then((result) => {
                  // Said from the toolbox's settings after the switch, not promised.
                  const now = result.servers.find((x) => x.gatewayId === s.gatewayId && x.upstream === s.upstream);
                  toast.show("ok", allow ? `Claude can now change GitHub through hmcp. ${changesLine(now?.changes ?? null)}` : "Your GitHub server can only look again.");
                  if (result.note) toast.show("info", result.note);
                  res.reload();
                })
                .catch((err) => toast.show("bad", errorText(err)))
                .finally(() => setBusy(null));
            }}
            onCheck={() => {
              setBusy(`check:${s.upstream}`);
              githubApi
                .check(s)
                .then((c) => {
                  setChecks((all) => ({ ...all, [`${s.gatewayId}/${s.upstream}`]: c }));
                  // The card's line now grades the list this check took.
                  res.reload();
                })
                .catch((err) => toast.show("bad", errorText(err)))
                .finally(() => setBusy(null));
            }}
          />
        ))}

        <ul className="flex flex-col">
          {d.doors.map((door) => (
            <DoorRow
              key={door.id}
              door={door}
              busy={busy}
              onBlock={(close) =>
                run(
                  "claude-code",
                  () => githubApi.claudeCode(close),
                  close ? "GitHub is blocked in Claude Code. Restart Claude Code to be sure it's applied." : "The block was taken out of Claude Code's settings."
                )
              }
              onConfirm={(done) => run(`confirm:${door.id}`, () => githubApi.confirm(door.id, done), done ? "Noted as done." : "Noted as not done yet.")}
            />
          ))}
        </ul>

        <Banner tone="info">{HONEST_NOTE}</Banner>
        <p className="text-[12.5px] text-soft">{ORG_NOTE}</p>
      </div>
    </Card>
  );
}

function ServerRow({
  server: s,
  busy,
  check,
  onSwitch,
  onCheck
}: {
  server: GithubServer;
  busy: string | null;
  check: GithubCheck | null;
  onSwitch: (allow: boolean) => void;
  onCheck: () => void;
}) {
  const name = useServerName()(s.upstream, s.gatewayId);
  if (s.access === null) return null;
  return (
    <div className="rounded-2xl bg-sunken/60 px-4 py-3 text-[14px]">
      <p className="font-medium">
        {name} in {s.gatewayLabel}
        {idWorthShowing(s.upstream, name) && <span className="ml-2 font-mono text-[12px] font-normal text-soft">{s.upstream}</span>}
      </p>
      <p className="mt-1 text-muted">{s.access === "readonly" ? READONLY_LINE : CHANGES_ON_LINE}</p>
      {/* What the read-only address lists says nothing about the changes it would offer, so that is said rather than guessed. */}
      <p className="mt-1 text-muted">{s.access === "readonly" ? ONCE_SWITCHED_LINE : changesLine(s.changes)}</p>
      <div className="mt-3 flex flex-wrap gap-2">
        {s.access === "readonly" ? (
          <Button size="sm" variant="primary" icon="shield-check" loading={busy === `switch:${s.upstream}`} onClick={() => onSwitch(true)}>
            {SWITCH_ON}
          </Button>
        ) : (
          <>
            <Button size="sm" variant="primary" icon="check" loading={busy === `check:${s.upstream}`} onClick={onCheck}>
              Check it works
            </Button>
            <Button size="sm" variant="ghost" icon="eye" loading={busy === `switch:${s.upstream}`} onClick={() => onSwitch(false)}>
              {SWITCH_OFF}
            </Button>
          </>
        )}
      </div>
      {check && (
        <div className="mt-3">
          <ul className="flex flex-col gap-1.5">
            {check.lines.map((line) => (
              <li key={line.text} className="flex gap-2">
                <Icon name={line.ok ? "check" : "warning"} size={17} className={line.ok ? "mt-0.5 shrink-0 text-ok" : "mt-0.5 shrink-0 text-bad"} />
                <span>
                  <span className="sr-only">{line.ok ? "Passed: " : "Needs a look: "}</span>
                  {line.text}
                </span>
              </li>
            ))}
          </ul>
          <p className="mt-2 text-[12.5px] text-soft">{check.note}</p>
        </div>
      )}
    </div>
  );
}

function DoorRow({
  door,
  busy,
  onBlock,
  onConfirm
}: {
  door: GithubDoor;
  busy: string | null;
  onBlock: (close: boolean) => void;
  onConfirm: (done: boolean) => void;
}) {
  const pill = doorPill(door);
  const manual = door.links !== undefined;
  return (
    <li className="flex flex-col gap-2 border-b border-faint py-3 last:border-b-0">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-[15px] font-medium">{door.label}</span>
        <Pill tone={pill.tone}>{pill.label}</Pill>
      </div>
      <p className="text-[13.5px] text-muted">{door.detail}</p>

      {manual ? (
        <>
          <ul className="flex flex-col gap-2">
            {door.links!.map((link) => (
              <li key={link.url} className="flex flex-col gap-1 sm:flex-row sm:items-center sm:gap-3">
                <LinkButton href={link.url} external size="sm" icon="external" className="shrink-0">
                  {link.label}
                </LinkButton>
                <span className="text-[13px] text-muted">{link.press}</span>
              </li>
            ))}
          </ul>
          {door.why && <p className="text-[12.5px] text-soft">{door.why}</p>}
          <Checkbox checked={door.confirmed === true} disabled={busy === `confirm:${door.id}`} onChange={onConfirm} label="I've done this" />
        </>
      ) : (
        door.state !== "closed" &&
        door.fix.length > 0 && (
          <ol className="ml-5 list-decimal text-[13px] text-muted">
            {door.fix.map((step) => (
              <li key={step}>{step}</li>
            ))}
          </ol>
        )
      )}

      {door.id === "claude-code-terminal" && door.state === "harder" && <p className="text-[13px] text-muted">{HONEST_NOTE}</p>}
      {door.id === "claude-code-terminal" && (
        <div className="flex flex-wrap gap-2">
          {door.state !== "closed" && door.state !== "harder" && (
            <Button size="sm" variant="primary" icon="lock" loading={busy === "claude-code"} onClick={() => onBlock(true)}>
              Block GitHub in Claude Code (all projects)
            </Button>
          )}
          {door.undoable?.includes("user") && (
            <Button size="sm" variant="ghost" icon="refresh" loading={busy === "claude-code"} onClick={() => onBlock(false)}>
              Undo
            </Button>
          )}
        </div>
      )}
    </li>
  );
}
