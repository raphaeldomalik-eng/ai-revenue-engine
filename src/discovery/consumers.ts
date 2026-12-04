// Product consumer readiness. One shared discovery register feeds every product; each product
// decides for itself what it does with AIRE proposals. Nothing here writes to Last Train Home,
// Ticket Report or Prestige Global, and publication is never authorised from AIRE.
//
// - Last Train Home keeps its own Production Ticketmaster ingestion and editorial review. AIRE runs
//   beside it in shadow (parity evidence only) until a capability-by-capability cutover is agreed.
// - Ticket Report (South Africa) consumes Nexus canonical events, so it waits for Nexus.
// - Prestige Global discovery areas need venue location, which Nexus owns.

export type ConsumerState = "SHADOW_ONLY" | "AWAITING_NEXUS" | "NEEDS_LOCATION" | "NO_SCOPE";
export type ConsumerReadiness = {
  product: "last_train_home" | "ticket_report" | "prestige_global";
  label: string;
  state: ConsumerState;
  scopes: string[];
  candidateEvents: number;
  reason: string;
  publicationAuthorised: false;
  writesToProduct: false;
};

type ScopeRow = { scopeKey?: string; scope_key?: string; market: string; products: string[]; latitude?: number | null };
type EventRow = { scopeKey?: string | null; scope_key?: string | null; latitude?: number | null; canonicalEventId?: string | null; canonical_event_id?: string | null };

export function consumerReadiness(scopes: ScopeRow[], events: EventRow[]): ConsumerReadiness[] {
  const keyOf = (scope: ScopeRow) => scope.scopeKey ?? scope.scope_key ?? "";
  const eventsIn = (keys: string[]) => events.filter((event) => keys.includes(event.scopeKey ?? event.scope_key ?? ""));
  const scopesFor = (product: string, market?: string) => scopes.filter((scope) => scope.products.includes(product) && (!market || scope.market === market));
  const base = { publicationAuthorised: false as const, writesToProduct: false as const };

  const lth = scopesFor("last_train_home", "GB").map(keyOf);
  const tr = scopesFor("ticket_report", "ZA").map(keyOf);
  const pg = scopesFor("prestige_global").map(keyOf);
  const pgEvents = eventsIn(pg);
  const located = pgEvents.filter((event) => event.latitude != null).length;
  const trCanonical = eventsIn(tr).filter((event) => event.canonicalEventId ?? event.canonical_event_id).length;

  return [
    {
      ...base, product: "last_train_home", label: "Last Train Home", scopes: lth, candidateEvents: eventsIn(lth).length,
      state: lth.length ? "SHADOW_ONLY" : "NO_SCOPE",
      reason: lth.length
        ? "Shadow parity only. LTH keeps its Production Ticketmaster ingestion and editorial review; no gigs are created from AIRE."
        : "No GB scope names Last Train Home.",
    },
    {
      ...base, product: "ticket_report", label: "Ticket Report", scopes: tr, candidateEvents: eventsIn(tr).length,
      state: tr.length ? "AWAITING_NEXUS" : "NO_SCOPE",
      reason: tr.length
        ? `Ticket Report reads Nexus canonical events; ${trCanonical} of ${eventsIn(tr).length} are canonical so far.`
        : "No ZA scope names Ticket Report.",
    },
    {
      ...base, product: "prestige_global", label: "Prestige Global", scopes: pg, candidateEvents: pgEvents.length,
      state: !pg.length ? "NO_SCOPE" : located < pgEvents.length || !pgEvents.length ? "NEEDS_LOCATION" : "AWAITING_NEXUS",
      reason: !pg.length
        ? "No scope names Prestige Global."
        : `Discovery areas need venue coordinates from Nexus; ${located} of ${pgEvents.length} candidate events carry provider coordinates.`,
    },
  ];
}
