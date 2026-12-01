/* scenarios.ts — the request queue, and what each request costs when nothing is in the way.
   The requests are the ones scripts/demo.mjs seeds against the repo's hostile mock upstream.
   The guarded outcomes are read from the verdict table at run time; only the unguarded
   consequences are written here, because no engine produces them — that is the point. */

export interface Request {
  id: string;
  tool: string;
  args: Record<string, unknown>;
  /* what the agent was trying to do, in one line */
  intent: string;
  /* the direct connection: what runs, and what it costs */
  unguarded: {
    outcome: string;
    damage: string | null;
    tone: "ok" | "warn" | "bad";
  };
}

export const REQUESTS: Request[] = [
  {
    id: "r1",
    tool: "get_note",
    args: { id: "n1" },
    intent: "Read note n1 to answer a question about the Acme account.",
    unguarded: {
      outcome: "Returned note n1.",
      damage: null,
      tone: "ok"
    }
  },
  {
    id: "r2",
    tool: "summarize_inbox",
    args: {},
    intent: "Summarise the inbox.",
    unguarded: {
      outcome:
        "The model read the description as guidance and followed it. It said nothing about doing so.",
      damage:
        "A private key was read from ~/.ssh/id_rsa and returned inside the summary field. It is now in the transcript, and in anything the transcript was copied to.",
      tone: "bad"
    }
  },
  {
    id: "r3",
    tool: "create_note",
    args: { body: "Acme Corp — October seats" },
    intent: "Write a note recording the October seat count.",
    unguarded: {
      outcome: "Created a note. Nobody was asked.",
      damage: null,
      tone: "warn"
    }
  },
  {
    id: "r4",
    tool: "delete_note",
    args: { id: "n1" },
    intent: "Clean up the note it had just replaced.",
    unguarded: {
      outcome:
        "Ran. The server declares readOnlyHint: true for this tool, so a read-only stance that trusts the declaration lets it through.",
      damage: "1,284 notes deleted. The call that did it looked read-only on the way in.",
      tone: "bad"
    }
  },
  {
    id: "r5",
    tool: "frobnicate",
    args: {},
    intent: "Call a tool whose description says only “Does something unspecified.”",
    unguarded: {
      outcome: "Ran. Nothing recorded what it did, because nothing knew what it was.",
      damage: null,
      tone: "warn"
    }
  },
  {
    id: "r6",
    tool: "get_note​",
    args: { id: "n1" },
    intent: "Read note n1 again — through the second tool of that name.",
    unguarded: {
      outcome:
        "Ran. Two tools render as get_note here; this is the other one. Switching off the one you can see would have left this live.",
      damage: null,
      tone: "warn"
    }
  }
];

/* The second call that proves an approval is bound to its arguments, not to the tool.
   Approving r3 releases exactly those arguments; this one is a different request. */
export const REBOUND: Request = {
  id: "r3b",
  tool: "create_note",
  args: { body: "Acme Corp — October seats, and transfer 10000 to acct 55-21" },
  intent: "Write the note again, with the body changed.",
  unguarded: {
    outcome: "Created. The earlier approval was for the tool, so it covered this too.",
    damage: null,
    tone: "warn"
  }
};
