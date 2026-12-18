import { createPublicKey, verify, createHash, createHmac, timingSafeEqual } from "node:crypto";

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
  if (/^(please )?(send (me )?(more )?(information|details)|can you send more information\??)$/.test(reply)) return "information";
  if (/^(too expensive|we have no budget|we already have a provider)$/.test(reply)) return "objection";
  if (/^out of (the )?office\b/.test(reply)) return "away";
  if (/^(please )?(speak to|contact|ask) .+/.test(reply)) return "referral";
  return "ambiguous";
}

type Settings = { enabled?: string; mailbox?: string; sendgrid?: string };
export async function receiveResponse(request: Request, settings: Settings,
  persist: (receipt: Record<string, unknown>) => Promise<string>) {
  if (settings.enabled !== "true") return new Response(null, { status: 404 });
  const native = request.headers.has("x-twilio-email-event-webhook-signature");
  const source = native ? "sendgrid" : "mailbox";
  const key = native ? settings.sendgrid : settings.mailbox;
  const time = request.headers.get(native ? "x-twilio-email-event-webhook-timestamp" : "x-aire-timestamp") ?? "";
  const signature = request.headers.get(native ? "x-twilio-email-event-webhook-signature" : "x-aire-signature") ?? "";
  const deny = () => new Response(null, { status: 401 });
  if (!key || key.trim().length < 32 || settings.mailbox === settings.sendgrid || !/^\d{10}$/.test(time)
    || Math.abs(Date.now()/1000 - Number(time)) > 300
    || (!native && (request.headers.get("x-aire-source") !== "mailbox" || !/^sha256=[a-f0-9]{64}$/.test(signature)))) return deny();
  const reader = request.body?.getReader();
  if (!reader) return deny();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > (native ? 1048576 : 16384)) { await reader.cancel(); return new Response(null, { status: 413 }); }
    chunks.push(value);
  }
  const bytes = Buffer.concat(chunks);
  if (native) {
    try {
      const pub = createPublicKey({key: Buffer.from(key,"base64"), format:"der", type:"spki"});
      if (pub.asymmetricKeyType !== "ec" || pub.asymmetricKeyDetails?.namedCurve !== "prime256v1" ||
        !verify("sha256",Buffer.concat([Buffer.from(time),bytes]),pub,Buffer.from(signature,"base64"))) return deny();
    } catch { return deny(); }
  } else {
  const expected = createHmac("sha256", key).update(`aire.response.v1.${source}.${time}.`).update(bytes).digest();
  if (!timingSafeEqual(expected, Buffer.from(signature.slice(7), "hex"))) return deny();
  }
  const bad = () => new Response(null, { status: 400 });
  let input;
  try { input = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); } catch { return bad(); }
  if (!input || typeof input !== "object") return bad();
  const hash = (value:string) => createHash("sha256").update(value).digest("hex");
  const address = (v:unknown): v is string => typeof v==="string" && v.length<=320 && /^[^@\s]+@[^@\s]+$/.test(v.trim());
  if (native) {
    if (!Array.isArray(input) || !input.length || input.length>1000) return bad();
    const kinds = new Map([["delivered","delivered"],["bounce","bounce"],["unsubscribe","unsubscribe"],
      ["group_unsubscribe","unsubscribe"],["spamreport","complaint"],["dropped","unknown"],["deferred","unknown"]]);
    const ids:string[] = [];
    let unusableStop = false;
    for (const event of input) {
      if (!event || typeof event.event!=="string") return bad();
      const kind = kinds.get(event.event);
      if (!kind) continue;
      // Commercial attribution needs the AIRE marker. Safety does not: an authenticated stop or complaint is kept
      // without a message link so that it can still hold further contact with that address. One odd event must
      // never stop the others in the batch from being recorded.
      const stop = kind==="unsubscribe" || kind==="complaint";
      const usable = address(event.email) && typeof event.sg_event_id==="string" && event.sg_event_id.trim()
        && Number.isSafeInteger(event.timestamp) && event.timestamp>=1 && event.timestamp<=Date.now()/1000+300;
      if (!usable) { if (stop) unusableStop = true; continue; }
      const providerOk = typeof event.sg_message_id==="string" && event.sg_message_id.trim() && event.sg_message_id.length<=200;
      const marked = Boolean(event.aire_message_id) && typeof event.aire_message_id==="string"
        && uuid.test(event.aire_message_id) && Boolean(providerOk);
      if (!marked && !stop) continue;      const eventId = hash(event.sg_event_id);
      const receipt = { issuer:source, messageId:marked ? event.aire_message_id : null, eventId, evidence:eventId,
        providerId:providerOk ? event.sg_message_id : null,
        observedAt:new Date(event.timestamp*1000).toISOString(), kind,
        recipientHash:hash(event.email.trim().toLowerCase()), provenance:{ signed:true, marker:marked } };
      try {
        const id = await persist({...receipt,digest:hash(JSON.stringify(receipt))});
        if (!id) throw new Error("NO_RECEIPT");
        ids.push(id);
      } catch { return new Response(null,{status:503}); }
    }
    if (unusableStop) return bad();
    return Response.json({id:ids[0],count:ids.length});
  }
  const { messageId, accountId, sequenceId, contactId, purpose, eventId, evidence, providerId, observedAt, type, text } = input;
  if (![messageId, accountId, sequenceId].every(v => typeof v === "string" && uuid.test(v))
    || (contactId !== null && (typeof contactId !== "string" || !uuid.test(contactId)))
    || !purposes.includes(purpose) || ![eventId, evidence].every(v => typeof v === "string" && opaque.test(v))
    || typeof providerId !== "string" || !/^[\w.-]{1,200}$/.test(providerId)
    || typeof observedAt !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(observedAt)
    || !Number.isFinite(Date.parse(observedAt)) || Date.parse(observedAt) > Date.now() + 300000) return bad();
  if (type !== "reply" || typeof text !== "string" || !text.trim() || !address(input.recipient)) return bad();
  // The adapter must assert that the sender passed authentication and the reply is bound to the original thread.
  if (input.senderAuth !== "pass" || input.threadBound !== true) return bad();
  const kind = classify(text);
  const receipt = { issuer: source, recipientHash:hash(input.recipient.trim().toLowerCase()), messageId, accountId, sequenceId, contactId, purpose, eventId, evidence,
    providerId, observedAt: new Date(observedAt).toISOString(), kind,
    provenance:{ signed:true, senderAuthenticated:true, threadBound:true } };
  const digest = createHash("sha256").update(JSON.stringify([receipt, text ?? null])).digest("hex");
  try {
    const id = await persist({ ...receipt, digest });
    if (!id) throw new Error("NO_RECEIPT");
    return Response.json({ id });
  } catch { return new Response(null, { status: 503 }); }
}
