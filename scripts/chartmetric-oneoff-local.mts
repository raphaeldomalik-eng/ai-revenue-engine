import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { defaultOneOffAllowance, FileChartmetricPilotStore } from "../src/nexus/chartmetric/file-store.ts";
import { planChartmetricCostPilot } from "../src/nexus/chartmetric/pilot.ts";
import {
  executeChartmetricCostPilotProbes,
  type ChartmetricPilotOperatorAttestation,
} from "../src/nexus/chartmetric/pilot-runner.ts";

function envFile(path: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
    const match = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
    if (match) result[match[1]!] = match[2]!;
  }
  return result;
}

function jsonFile<T>(path: string): T {
  return JSON.parse(readFileSync(path, "utf8")) as T;
}

const { values } = parseArgs({
  options: {
    "plan-request": { type: "string" },
    "attestations": { type: "string" },
    "state-dir": { type: "string" },
    "existing-config": { type: "string" },
    execute: { type: "boolean", default: false },
  },
  allowPositionals: false,
});

if (!values["plan-request"] || !values.attestations || !values["state-dir"] || !values["existing-config"]) {
  console.error("Required: --plan-request <json> --attestations <json> --state-dir <private-dir> --existing-config <env-file>");
  process.exit(2);
}

const nowIso = new Date().toISOString();
const planRequest = jsonFile<Record<string, unknown>>(resolve(values["plan-request"]));
const attestations = jsonFile<ChartmetricPilotOperatorAttestation>(resolve(values.attestations));
const existing = envFile(resolve(values["existing-config"]));
const plan = planChartmetricCostPilot(planRequest, { now: () => Date.parse(nowIso) });
const store = new FileChartmetricPilotStore(resolve(values["state-dir"]), defaultOneOffAllowance(nowIso));
const release = store.acquireLease({
  operatorId: attestations.operatorId,
  nowIso,
  expiresAt: new Date(Date.parse(nowIso) + 60 * 60_000).toISOString(),
});

try {
  const recipientBindings = Object.fromEntries(
    (planRequest.subjects as Array<{ subjectId: string; recipient: { tenantId: string; recipientId: string } }>)
      .map((subject) => [subject.subjectId, subject.recipient]),
  );
  const token = existing.ACP_CHARTMETRIC_REFRESH_TOKEN?.trim() ?? "";
  if (values.execute && !token) {
    console.log(JSON.stringify({
      status: "ACTION_BLOCKED",
      reasonCode: "CHARTMETRIC_EXISTING_CONFIG_CREDENTIAL_KEY_ABSENT",
      networkCalls: 0,
    }));
    process.exitCode = 1;
  } else {
    const result = await executeChartmetricCostPilotProbes(plan, {
      attestations,
      execute: values.execute,
      options: {
        store,
        env: {
          AIRE_CHARTMETRIC_LIVE_ENABLED: values.execute ? "true" : "false",
          AIRE_CHARTMETRIC_PILOT_LIVE_ENABLED: values.execute ? "true" : "false",
          AIRE_CHARTMETRIC_PILOT_RECIPIENTS: JSON.stringify(recipientBindings),
          CHARTMETRIC_REFRESH_TOKEN: token,
        },
      },
    });
    const receiptPath = resolve(values["state-dir"], `pilot-${plan.pilotId}-receipt.json`);
    writeFileSync(receiptPath, JSON.stringify(result, null, 2), { encoding: "utf8", mode: 0o600 });
    console.log(JSON.stringify({
      status: result.status,
      reasonCode: result.reasonCode,
      pilotId: result.pilotId,
      networkCalls: result.networkCalls,
      requestsAttempted: result.requestsAttempted,
      requestsCompleted: result.requestsCompleted,
      creditsReserved: result.creditsReserved,
      creditsCharged: result.creditsCharged,
      creditsConservativelyAccounted: result.creditsConservativelyAccounted,
      remainingApprovedCredits: result.remainingApprovedCredits,
      stateDigest: store.stateDigest(),
      receiptPath,
    }));
    if (result.status === "STOPPED" || result.status === "DENIED_PRE_NETWORK") process.exitCode = 1;
  }
} finally {
  release();
}
