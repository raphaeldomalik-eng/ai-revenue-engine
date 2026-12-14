import { createHash, createHmac, timingSafeEqual } from "node:crypto";

// Normalised, authenticated adapter envelope. Never accept unsigned provider payloads.
// Retain an opaque evidence reference, not correspondence, addresses or URLs.
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const opaque = /^[A-Za-z0-9_-]{1,150}$/;
const purposes = ["SALES", "SERVICE", "LISTING_OPERATIONAL", "RIGHTS_PERMISSION", "MARKETING"];

function classify(text: string) {
  const reply = text.trim().toLowerCase().replace(/[.!]+$/, "");
  if (/^(please )?(unsubscribe( me)?|remove me( from your list)?|stop( emailing me)?|do not contact me)$/.test(reply)) return "unsubscribe";
  if (/^(no thanks|not interested|no thank you)$/.test(reply)) return "refusal";
  if (/^(please )?(send (me )?(pricing|a quote)|book a demo|i would like a demo)$/.test(reply)) return "interested";
  if (/^out of (the )?office\b/.test(reply)) return "away";
  if (/^(please )?(speak to|contact|ask) .+/.test(reply)) return "referral";
  return "ambiguous";
}

type Settings = { enabled?: string; mailbox?: string; sendgrid?: string };
export async function receiveResponse(request: Request, settings: Settings,
  persist: (receipt: Record<string, unknown>) => Promise<string>) {
  if (settings.enabled !== "true") return new Response(null, { status: 404 });
  const source = request.headers.get("x-aire-source");
  const key = source === "mailbox" ? settings.mailbox : source === "sendgrid" ? settings.sendgrid : undefined;
  const time = request.headers.get("x-aire-timestamp") ?? "";
  const signature = request.headers.get("x-aire-signature") ?? "";
  const deny = () => new Response(null, { status: 401 });
  if (!key || key.trim().length < 32 || settings.mailbox === settings.sendgrid || !/^\d{10}$/.test(time)
    || Math.abs(Date.now() / 1000 - Number(time)) > 300 || !/^sha256=[a-f0-9]{64}$/.test(signature)) return deny();
  const reader = request.body?.getReader();
  if (!reader) return deny();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > 16384) { await reader.cancel(); return new Response(null, { status: 413 }); }
    chunks.push(value);
  }
  const bytes = Buffer.concat(chunks);
  const expected = createHmac("sha256", key).update(`aire.response.v1.${source}.${time}.`).update(bytes).digest();
  if (!timingSafeEqual(expected, Buffer.from(signature.slice(7), "hex"))) return deny();
  const bad = () => new Response(null, { status: 400 });
  let input;
  try { input = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); } catch { return bad(); }
  if (!input || typeof input !== "object") return bad();
  const { messageId, accountId, sequenceId, contactId, purpose, eventId, evidence, providerId, observedAt, type, text } = input;
  if (![messageId, accountId, sequenceId].every(v => typeof v === "string" && uuid.test(v))
    || (contactId !== null && (typeof contactId !== "string" || !uuid.test(contactId)))
    || !purposes.includes(purpose) || ![eventId, evidence].every(v => typeof v === "string" && opaque.test(v))
    || typeof providerId !== "string" || !/^[\w.-]{1,200}$/.test(providerId)
    || typeof observedAt !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(observedAt)
    || !Number.isFinite(Date.parse(observedAt)) || Date.parse(observedAt) > Date.now() + 300000) return bad();
  if (source === "mailbox" ? type !== "reply" || typeof text !== "string" || !text.trim()
    : !["delivered", "bounce", "unsubscribe", "unknown", "complaint"].includes(type) || text !== undefined) return bad();
  const kind = source === "mailbox" ? classify(text) : type;
  const receipt = { issuer: source, messageId, accountId, sequenceId, contactId, purpose, eventId, evidence,
    providerId, observedAt: new Date(observedAt).toISOString(), kind };
  const digest = createHash("sha256").update(JSON.stringify([receipt, text ?? null])).digest("hex");
  try {
    const id = await persist({ ...receipt, digest });
    if (!id) throw new Error("NO_RECEIPT");
    return Response.json({ id });
  } catch { return new Response(null, { status: 503 }); }
}
