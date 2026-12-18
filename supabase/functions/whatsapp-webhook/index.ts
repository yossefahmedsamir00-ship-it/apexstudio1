import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2.118.0";

const MAX_BODY_BYTES = 1024 * 1024;
const jsonResponse = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
const emptyResponse = (status: number, body = "") =>
  new Response(body, {
    status,
    headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" },
  });

function getSecretKey(): string | undefined {
  const raw = Deno.env.get("SUPABASE_SECRET_KEYS");
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      if (typeof parsed.default === "string") return parsed.default;
    } catch {
      // Fall through to the legacy key for existing deployments.
    }
  }
  return Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
}

async function readRawBody(req: Request): Promise<Uint8Array> {
  const declared = req.headers.get("content-length");
  if (declared !== null) {
    if (!/^\d+$/.test(declared) || Number(declared) > MAX_BODY_BYTES) {
      throw new Error("body_too_large");
    }
  }
  if (!req.body) throw new Error("empty_body");
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_BODY_BYTES) {
        await reader.cancel().catch(() => {});
        throw new Error("body_too_large");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const result = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result;
}

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function hmacSha256Hex(secret: string, body: Uint8Array): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return toHex(new Uint8Array(await crypto.subtle.sign("HMAC", key, body)));
}

function safeEqualHex(a: string, b: string): boolean {
  if (!/^[a-f0-9]{64}$/i.test(a) || !/^[a-f0-9]{64}$/i.test(b)) return false;
  let mismatch = 0;
  for (let i = 0; i < a.length; i++) mismatch |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return mismatch === 0;
}

async function sha256Hex(value: string): Promise<string> {
  return toHex(new Uint8Array(await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(value),
  )));
}

function messageText(message: Record<string, unknown>): string {
  const type = typeof message.type === "string" ? message.type : "unknown";
  if (type === "text" && message.text && typeof message.text === "object") {
    const body = (message.text as Record<string, unknown>).body;
    return typeof body === "string" ? body.trim().slice(0, 8000) : "";
  }
  if (type === "button" && message.button && typeof message.button === "object") {
    const button = message.button as Record<string, unknown>;
    return ("[WhatsApp button] " + String(button.text ?? button.payload ?? "")).trim().slice(0, 8000);
  }
  if (type === "interactive" && message.interactive && typeof message.interactive === "object") {
    const interactive = message.interactive as Record<string, unknown>;
    const buttonReply = interactive.button_reply as Record<string, unknown> | undefined;
    const listReply = interactive.list_reply as Record<string, unknown> | undefined;
    const selected = buttonReply ?? listReply;
    if (selected) {
      return ("[WhatsApp selection] " + String(selected.title ?? selected.id ?? "")).trim().slice(0, 8000);
    }
  }
  return `[WhatsApp ${type} message received]`;
}

async function saveInboundMessage(
  admin: ReturnType<typeof createClient>,
  input: {
    from: string;
    messageId: string;
    text: string;
    contactName: string | null;
    phoneNumberId: string;
  },
): Promise<void> {
  const visitorHash = await sha256Hex("apex-whatsapp-visitor:" + input.from);
  const { data: owner, error: ownerError } = await admin
    .from("apex_owner_settings")
    .select("owner_user_id")
    .eq("id", true)
    .maybeSingle();
  if (ownerError || !owner?.owner_user_id) {
    throw new Error("owner_not_configured");
  }

  let { data: conversation, error: conversationError } = await admin
    .from("client_conversations")
    .select("id,client_name")
    .eq("visitor_token_hash", visitorHash)
    .order("updated_at", { ascending: false })
    .limit(1)
    .maybeSingle();

  if (conversationError) throw new Error("conversation_lookup_failed");

  if (!conversation) {
    const { data: created, error: createError } = await admin
      .from("client_conversations")
      .insert({
        owner_user_id: owner.owner_user_id,
        visitor_token_hash: visitorHash,
        client_name: input.contactName ?? "WhatsApp contact",
        subject: "WhatsApp inquiry",
        status: "waiting_owner",
        last_client_message_at: new Date().toISOString(),
      })
      .select("id,client_name")
      .single();

    if (createError || !created) {
      // A parallel webhook may have created the conversation first; recover by reading it.
      const { data: recovered, error: recoverError } = await admin
        .from("client_conversations")
        .select("id,client_name")
        .eq("visitor_token_hash", visitorHash)
        .order("updated_at", { ascending: false })
        .limit(1)
        .maybeSingle();
      if (recoverError || !recovered) throw new Error("conversation_create_failed");
      conversation = recovered;
    } else {
      conversation = created;
    }
  }

  const { error: messageError } = await admin.from("client_messages").insert({
    conversation_id: conversation.id,
    sender_type: "client",
    body: input.text,
    idempotency_key: input.messageId,
    message_status: "sent",
    attachment_metadata: [{
      provider: "whatsapp",
      message_type: input.text.startsWith("[WhatsApp ") ? "non_text" : "text",
      phone_number_id: input.phoneNumberId,
    }],
  });

  if (messageError && messageError.code !== "23505") {
    throw new Error("message_insert_failed");
  }

  if (messageError?.code === "23505") return; // Meta retries are safely idempotent.

  const now = new Date().toISOString();
  const { error: updateError } = await admin
    .from("client_conversations")
    .update({
      client_name: input.contactName ?? conversation.client_name ?? "WhatsApp contact",
      last_client_message_at: now,
      updated_at: now,
      status: "waiting_owner",
      owner_user_id: owner.owner_user_id,
    })
    .eq("id", conversation.id);
  if (updateError) throw new Error("conversation_update_failed");
}

Deno.serve(async (req: Request) => {
  const verifyToken = Deno.env.get("WHATSAPP_VERIFY_TOKEN")?.trim();
  const appSecret = Deno.env.get("WHATSAPP_APP_SECRET")?.trim();
  const expectedPhoneNumberId = Deno.env.get("WHATSAPP_PHONE_NUMBER_ID")?.trim();
  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const supabaseKey = getSecretKey();

  if (req.method === "GET") {
    if (!verifyToken) return emptyResponse(503);
    const url = new URL(req.url);
    const mode = url.searchParams.get("hub.mode");
    const token = url.searchParams.get("hub.verify_token");
    const challenge = url.searchParams.get("hub.challenge");
    if (mode === "subscribe" && token === verifyToken && challenge) {
      return emptyResponse(200, challenge);
    }
    return emptyResponse(403);
  }

  if (req.method !== "POST") return emptyResponse(405);
  if (!appSecret || !expectedPhoneNumberId || !supabaseUrl || !supabaseKey) {
    return emptyResponse(503);
  }
  const contentType = (req.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
  if (contentType !== "application/json") return emptyResponse(415);

  let rawBody: Uint8Array;
  try {
    rawBody = await readRawBody(req);
  } catch (error) {
    return emptyResponse(error instanceof Error && error.message === "body_too_large" ? 413 : 400);
  }

  const signatureHeader = req.headers.get("x-hub-signature-256") ?? "";
  const suppliedSignature = signatureHeader.startsWith("sha256=")
    ? signatureHeader.slice(7)
    : "";
  const expectedSignature = await hmacSha256Hex(appSecret, rawBody);
  if (!safeEqualHex(suppliedSignature, expectedSignature)) {
    return emptyResponse(401);
  }

  let payload: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(rawBody));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return emptyResponse(400);
    payload = parsed as Record<string, unknown>;
  } catch {
    return emptyResponse(400);
  }

  if (payload.object !== "whatsapp_business_account" || !Array.isArray(payload.entry)) {
    return emptyResponse(200);
  }

  const admin = createClient(supabaseUrl, supabaseKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  try {
    for (const entry of payload.entry) {
      if (!entry || typeof entry !== "object") continue;
      const changes = (entry as Record<string, unknown>).changes;
      if (!Array.isArray(changes)) continue;
      for (const change of changes) {
        if (!change || typeof change !== "object") continue;
        const value = (change as Record<string, unknown>).value;
        if (!value || typeof value !== "object") continue;
        const data = value as Record<string, unknown>;
        const metadata = data.metadata as Record<string, unknown> | undefined;
        if (metadata?.phone_number_id !== expectedPhoneNumberId) continue;
        if (!Array.isArray(data.messages)) continue;

        const contactNames = new Map<string, string>();
        if (Array.isArray(data.contacts)) {
          for (const contact of data.contacts) {
            if (!contact || typeof contact !== "object") continue;
            const item = contact as Record<string, unknown>;
            const waId = typeof item.wa_id === "string" ? item.wa_id : "";
            const profile = item.profile as Record<string, unknown> | undefined;
            const name = typeof profile?.name === "string" ? profile.name.trim().slice(0, 120) : "";
            if (waId && name) contactNames.set(waId, name);
          }
        }

        for (const message of data.messages) {
          if (!message || typeof message !== "object") continue;
          const item = message as Record<string, unknown>;
          const from = typeof item.from === "string" ? item.from : "";
          const messageId = typeof item.id === "string" ? item.id : "";
          if (!/^[A-Za-z0-9._:-]{1,128}$/.test(from) || !/^wamid\.[A-Za-z0-9_+=\/-]{8,240}$/.test(messageId)) continue;
          const text = messageText(item);
          if (!text) continue;
          await saveInboundMessage(admin, {
            from,
            messageId,
            text,
            contactName: contactNames.get(from) ?? null,
            phoneNumberId: expectedPhoneNumberId,
          });
        }
      }
    }
    return emptyResponse(200);
  } catch (error) {
    console.error("WhatsApp webhook processing failed", error instanceof Error ? error.message : "unknown");
    return emptyResponse(500);
  }
});
