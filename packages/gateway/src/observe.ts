/**
 * What a gateway says when it is only observing.
 *
 * Observe mode enforces nothing, so the one way it does harm is by being left
 * on by someone who believes they are protected. This is the first thing the
 * process prints and it is printed again whenever a policy edit switches
 * enforcement off, as a block rather than a line so that it survives a screen
 * of other startup output.
 */
export function observeBanner(policyHint = "the policy file"): string[] {
  const rule = "=".repeat(78);
  return [
    rule,
    "  OBSERVE MODE -- the policy is NOT ENFORCED",
    "",
    "  Every call runs, including ones the policy would refuse or hold for a human.",
    "  Each is recorded with what the policy would have decided.",
    "",
    "  Still in force: a tool you have switched off stays off, injected text in a",
    "  tool's description is still handled, and egress rules still apply.",
    "",
    "  See what would have happened:   hmcp-gateway suggest",
    `  Start enforcing:                set "enforcement: enforce" in ${policyHint}`,
    rule
  ];
}
