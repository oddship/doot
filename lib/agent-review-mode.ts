export function requiresReviewAction(text: string, organize = false) {
  // This is a presentation requirement, not mailbox authorization. A review or
  // status request can finish with findings instead of an invented proposal.
  const clauses = text.split(/[.!?\n;]|\b(?:but|instead|however)\b/i);
  let restricted = false;
  let requested = false;
  for (const clause of clauses) {
    if (
      /\b(?:do not|don't|no|without)\s+(?:want\s+|(?:create|creating|apply|applying|change|changing|edit|editing|update|updating)(?:\s*(?:\/|or|and)\s*(?:create|creating|apply|applying|change|changing|edit|editing|update|updating))?\s+|new\s+|any\s+|a\s+|an\s+|the\s+)*(?:flows?|rules?|proposals?)\b/i.test(
        clause,
      )
    ) {
      restricted = true;
      continue;
    }
    const request =
      /\b(?:create|suggest|recommend|prepare|add|set up)\b[^.!?\n]*\b(?:flows?|rules?|proposals?)\b/i.exec(clause);
    if (!request) continue;
    // A coordinated list can put other prohibited operations between the
    // negation and "create/change proposals". Contrast clauses were split above.
    if (/\b(?:do not|don't)\b/i.test(clause.slice(0, request.index))) restricted = true;
    else requested = true;
  }
  return requested || (organize && !restricted);
}
