import type { ProvisionalTool } from "../../api";
import { Card, Pill } from "../../kit";
import { useServerName } from "../../shell/PageContext";
import { toolWords } from "../approvals/plain";
import { PROVISIONAL_EFFECT, provisionalStatus } from "../connections/connect-app-words";
import { plain, sentence } from "../connections/words";

/**
 * The tools a toolbox's servers offered when they were tested on the way in,
 * before the toolbox has run. Read-only: there are no switches and no rules
 * here, because only the list a running toolbox reports is trusted for those.
 */
export function ProvisionalTools({ tools, watching }: { tools: readonly ProvisionalTool[]; watching: boolean }) {
  const name = useServerName();
  const servers = [...new Set(tools.map((t) => t.upstream))].sort();
  return (
    <div className="flex flex-col gap-4">
      {servers.map((server) => (
        <Card key={server} title={name(server)}>
          <ul className="flex flex-col" aria-label={`Tools from ${name(server)}`}>
            {tools
              .filter((t) => t.upstream === server)
              .map((t) => (
                <li key={t.name} className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-faint py-2.5 last:border-b-0">
                  <span className="min-w-0 flex-1">
                    <span className="block text-[14px] font-medium">{toolWords(t.name).label}</span>
                    <span className="mono block truncate text-[12px] text-soft">{t.name}</span>
                    {t.withheld && <span className="block text-[12.5px] text-warn">{sentence(plain(t.withheld))}</span>}
                  </span>
                  <span className="text-[12.5px] text-muted">{PROVISIONAL_EFFECT[t.effect]}</span>
                  <Pill tone={t.verdict === "run" ? "ok" : t.verdict === "ask" ? "warn" : "bad"}>{provisionalStatus(t.verdict, watching)}</Pill>
                </li>
              ))}
          </ul>
        </Card>
      ))}
    </div>
  );
}
