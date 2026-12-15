import { createHash } from "node:crypto";
import { NEXUS_MAX_BODY_BYTES, parseNexusEnvelope, verifyNexusSignature } from "../nexus/transport.ts";
import { reconcileRootSettlementReceipts } from "./settlement.ts";

export const ROOT_SETTLEMENT_REQUEST = "eventsuite.aire-settlement-evaluation.v1";
export const FINANCE_SETTLEMENT_EVIDENCE = "prestige-finance.aire-settlement-evidence.v1";

type Env = Record<string, string | undefined>;
type Evaluation = Parameters<typeof reconcileRootSettlementReceipts>;
const reply = (status: number, body: Record<string, unknown>) =>
  Response.json(body, { status, headers: { "cache-control": "no-store" } });

const knownSharedKeys = [
  "NEXUS_HMAC_SECRET", "EVENT_SUITE_INCOMING_LEADS_WEBHOOK_SECRET",
  "AIRE_INTAKE_PI_HMAC_SECRET", "AIRE_CHARTMETRIC_PI_HMAC_SECRET", "AIRE_CHARTMETRIC_NEXUS_HMAC_SECRET",
  "AIRE_CHARTMETRIC_ACP_HMAC_SECRET",
];

function usableSecret(secret: string | undefined, env: Env) {
  return !!secret && secret.length >= 32 && !knownSharedKeys.some(key => env[key]?.trim() === secret);
}

function parseFinance(
  value: unknown,
  key: string | undefined,
  scope: Evaluation[1],
  opportunity: Evaluation[2],
  now: number,
): Evaluation[4] {
  if (value == null) return { recognised: null, billedCosts: null };
  const envelope = value as { raw?: unknown; timestamp?: unknown; signature?: unknown };
  if (!key || typeof envelope.raw !== "string" || typeof envelope.signature !== "string" ||
      typeof envelope.timestamp !== "string" ||
      !verifyNexusSignature(envelope.signature, envelope.timestamp, envelope.raw, key, now)) {
    throw new Error("FINANCE_EVIDENCE_DENIED");
  }
  const finance = parseNexusEnvelope(envelope.raw);
  if (finance.contractVersion !== FINANCE_SETTLEMENT_EVIDENCE || finance.originatingProduct !== "prestige_finance" ||
      finance.tenantId !== scope.tenantId || finance.beneficiaryId !== scope.beneficiaryId ||
      finance.currencyCode !== scope.currencyCode || finance.statementId !== scope.statementId ||
      finance.sourceRevision !== scope.sourceRevision || finance.version !== scope.version ||
      finance.opportunityId !== opportunity.id || finance.period !== opportunity.period) {
    throw new Error("FINANCE_EVIDENCE_DENIED");
  }
  if ((finance.recognised !== null && !Array.isArray(finance.recognised)) ||
      (finance.billedCosts !== null && !Array.isArray(finance.billedCosts))) {
    throw new Error("FINANCE_EVIDENCE_DENIED");
  }
  return { recognised: finance.recognised as Evaluation[4]["recognised"], billedCosts: finance.billedCosts as Evaluation[4]["billedCosts"] };
}

// Evaluation only. The binding cannot write to orders, opportunities, the ledger, or Finance.
export async function handleRootSettlementRequest(request: Request, env: Env = process.env, now = Date.now()) {
  if (env.AIRE_ROOT_SETTLEMENT_READ_ENABLED !== "true") return reply(404, { code: "AIRE_SETTLEMENT_NOT_AVAILABLE" });
  const root = env.AIRE_ROOT_SETTLEMENT_HMAC_SECRET?.trim();
  const financeKey = env.AIRE_FINANCE_SETTLEMENT_HMAC_SECRET?.trim();
  const tenant = env.AIRE_ROOT_SETTLEMENT_TENANT_ID?.trim();
  const beneficiary = env.AIRE_ROOT_SETTLEMENT_BENEFICIARY_ID?.trim();
  if (!root || !usableSecret(root, env) || !tenant || !beneficiary ||
      (financeKey && (!usableSecret(financeKey, env) || financeKey === root))) {
    return reply(503, { code: "AIRE_SETTLEMENT_BINDING_INVALID" });
  }
  if (Number(request.headers.get("content-length")) > NEXUS_MAX_BODY_BYTES) return reply(413, { code: "NEXUS_PAYLOAD_TOO_LARGE" });
  const raw = await request.text();
  if (Buffer.byteLength(raw, "utf8") > NEXUS_MAX_BODY_BYTES) return reply(413, { code: "NEXUS_PAYLOAD_TOO_LARGE" });
  const signature = request.headers.get("x-nexus-signature");
  if (!signature || !/^sha256=[0-9a-f]{64}$/.test(signature) ||
      !verifyNexusSignature(signature, request.headers.get("x-nexus-timestamp"), raw, root, now)) {
    return reply(401, { code: "AIRE_SETTLEMENT_SIGNATURE_DENIED" });
  }

  try {
    const body = parseNexusEnvelope(raw);
    if (body.contractVersion !== ROOT_SETTLEMENT_REQUEST) return reply(422, { code: "AIRE_SETTLEMENT_VERSION_UNSUPPORTED" });
    const scope = body.scope as Evaluation[1] | undefined;
    if (body.originatingProduct !== "event_suite" || scope?.tenantId !== tenant || scope.beneficiaryId !== beneficiary) {
      return reply(403, { code: "AIRE_SETTLEMENT_SCOPE_DENIED" });
    }
    const opportunity = body.opportunity as Evaluation[2] | undefined;
    if (!Array.isArray(body.receipts) || !body.statement || typeof opportunity?.id !== "string" ||
        !opportunity.id.trim() || !/^\d{4}-(0[1-9]|1[0-2])$/.test(opportunity.period)) {
      return reply(422, { code: "AIRE_SETTLEMENT_EVIDENCE_INVALID" });
    }
    const corroboration = parseFinance(body.finance, financeKey, scope, opportunity, now);
    const evaluated = reconcileRootSettlementReceipts(body.statement as Evaluation[0], scope, opportunity,
      body.receipts as Evaluation[3], corroboration);
    if (!evaluated) return reply(422, { code: "AIRE_SETTLEMENT_STATEMENT_UNVERIFIED" });
    return reply(200, {
      contractVersion: "aire.settlement-evaluation.v1",
      evidenceDigest: createHash("sha256").update(raw).digest("hex"),
      statementId: scope.statementId,
      statementVersion: scope.version,
      opportunityId: opportunity.id,
      currencyCode: scope.currencyCode,
      matched: evaluated.sales.matched.filter(row => row.opportunityId === opportunity.id).length,
      unmatchedOrders: evaluated.sales.unmatchedOrders,
      ...evaluated.finance,
    });
  } catch (error) {
    if (error instanceof Error && error.message === "FINANCE_EVIDENCE_DENIED") return reply(403, { code: error.message });
    return reply(422, { code: "AIRE_SETTLEMENT_EVIDENCE_INVALID" });
  }
}
