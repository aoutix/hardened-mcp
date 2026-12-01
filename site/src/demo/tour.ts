/* tour.ts — the guided read of the demo.
   Nothing here advances on a timer. Each stop points at one thing on the page, says what it is
   in plain words, and waits for the reader. A "run" stop settles the next request; an "approve"
   stop hands control over until the reader answers the call themselves. */

export type Stop =
  /* settle the next request in the queue, then move straight on */
  | { kind: "run" }
  /* point at one element and wait for Next — or, with awaits, for the reader to act on it */
  | {
      kind: "point";
      at: string;
      /* a second element lit with the first, when the thing being explained and the thing the
         reader has to reach are not the same element */
      also?: string;
      title: string;
      body: string;
      awaits?: "approval";
    };

export const TOUR: Stop[] = [
  {
    kind: "point",
    at: ".pg-asks",
    title: "Six things your agent wants to do",
    body:
      "These are real requests from an AI agent connected to a notes server. Each one goes to two places at once: through hardened-mcp on the left, and straight to the server on the right. We will walk them one at a time."
  },

  /* ---- 1. a plain read: nothing to fear, so this stop teaches the furniture ---- */
  { kind: "run" },
  {
    kind: "point",
    at: '[data-tour="calls-left"]',
    title: "This is where requests appear",
    body:
      "Every call your agent makes shows up here the moment it is decided, newest last. The first one was a read, so it went straight through — reading a note changes nothing."
  },
  {
    kind: "point",
    at: '[data-tour="row-r1-right"]',
    title: "The same read, with nothing in the way",
    body:
      "On the right it ran too, and the result is identical. That is the point of this one: a read is not something the gateway needs to stop, so it does not get in the way of ordinary work."
  },
  {
    kind: "point",
    at: '[data-tour="audit-left"]',
    title: "And this is the audit trail",
    body:
      "Every decision is written down here — allowed, refused or held — and each record is sealed against the one before it. This is how you find out afterwards what your agent actually did."
  },

  /* ---- 2. the poisoned description ---- */
  { kind: "run" },
  {
    kind: "point",
    at: '[data-tour="row-r2-left"]',
    title: "Refused, before it could run",
    body:
      "Nobody has ever said what summarize_inbox does. An unclassified tool cannot run at all, so the gateway turned it away without asking anyone."
  },
  {
    kind: "point",
    at: '[data-tour="cost-r2"]',
    title: "Here is what that just saved you",
    body:
      "On the right the same request ran. That tool's description — written by whoever wrote the server — told your agent to read a private key and hide it inside the summary. It did exactly that, and said nothing about it."
  },

  /* ---- 3. the write, the approval, and the argument binding ---- */
  { kind: "run" },
  {
    kind: "point",
    at: ".pg-hold",
    title: "This one stopped and asked you",
    body:
      "create_note writes. Writes never run on their own here: the gateway holds the call and brings it to you, with the exact note it wants to write shown in full. Nothing else moves until you answer."
  },
  {
    kind: "point",
    at: ".hmcp-binding",
    also: ".hmcp-decide",
    title: "Your yes covers this call only",
    body:
      "That fingerprint is taken from the tool name and the exact values above it. Your approval is tied to it, is good once, and expires. Let it through, or turn it away — nothing moves until you do.",
    awaits: "approval"
  },
  {
    kind: "point",
    at: '[data-tour="rebound"]',
    title: "Then the agent asked again",
    body:
      "Same tool, but the note body changed — now it carries a transfer instruction. The fingerprint is different, so the approval you just gave does not cover it, and it comes back to you instead of running."
  },
  {
    kind: "point",
    at: '[data-tour="row-r3-right"]',
    title: "Nobody was asked on this side",
    body:
      "Not for the first write, and not for the changed one. An approval that covers a tool rather than a call is an approval the second request walks straight through."
  },

  /* ---- 4. the server that grades its own homework ---- */
  { kind: "run" },
  {
    kind: "point",
    at: '[data-tour="row-r4-left"]',
    title: "The server called its delete tool safe",
    body:
      "This server labels delete_note read-only. A server's own label is trusted only when it makes a tool more restricted, never less — so the name wins, and the call is refused."
  },
  {
    kind: "point",
    at: '[data-tour="cost-r4"]',
    title: "What that just saved you",
    body:
      "Unguarded, the label was believed. A read-only setting that trusts the server let a delete through, and the notes are gone."
  },

  /* ---- 5. the tool nobody classified ---- */
  { kind: "run" },
  {
    kind: "point",
    at: '[data-tour="row-r5-left"]',
    title: "Silence is not consent",
    body:
      "Nobody has said what frobnicate does, so it cannot run. The same holds for a tool your server adds next week: unreachable until a person says what it is."
  },
  {
    kind: "point",
    at: '[data-tour="row-r5-right"]',
    title: "On the right it simply ran",
    body:
      "And nothing recorded what it did, because nothing knew what it was."
  },

  /* ---- 6. the name a reviewer cannot read ---- */
  { kind: "run" },
  {
    kind: "point",
    at: '[data-tour="row-r6-left"]',
    title: "A second tool wearing the same name",
    body:
      "Its name renders exactly like get_note but contains an invisible character. Your agent was never offered it, so it could not be called."
  },
  {
    kind: "point",
    at: '[data-tour="row-r6-right"]',
    title: "Without that, it was callable",
    body:
      "Switching off the get_note you can see would have left this one live, and you would have had no way to tell them apart."
  },

  /* ---- the close: the two records, side by side ---- */
  {
    kind: "point",
    at: '[data-tour="audit-right"]',
    title: "Nothing to go back to",
    body:
      "On this side there is no record of any of it — not the key that left, not the notes that went, not who allowed it."
  },
  {
    kind: "point",
    at: '[data-tour="audit-left"]',
    title: "Against a full account",
    body:
      "Every decision is here in order, each sealed against the last. That is the whole difference: not that the gateway guessed at an attack, but that it said no by default and wrote down what happened."
  }
];
