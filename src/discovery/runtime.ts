// Deployment-level structured provider configuration. Ticketmaster is configured only when the
// deployment opts in explicitly AND a credential is present; the database flag
// (aire_pipeline_control.structured_providers_enabled, default false, no RPC sets it) is a separate,
// independent gate. The key never leaves this closure and never appears in results or logs.
import type { StructuredProviders } from "./provider-worker.ts";
import { fetchTicketmasterScope } from "./ticketmaster.ts";

export function structuredProvidersFromEnv(env: Record<string, string | undefined>): StructuredProviders | undefined {
  const enabled = env.AIRE_TICKETMASTER_DISCOVERY_ENABLED?.trim().toLowerCase() === "true";
  const apiKey = env.AIRE_TICKETMASTER_API_KEY?.trim();
  if (!enabled || !apiKey) return undefined;
  return { TICKETMASTER: (scope, maxRequests) => fetchTicketmasterScope({ apiKey, scope, maxRequests }) };
}
