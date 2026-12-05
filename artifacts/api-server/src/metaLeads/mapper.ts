/**
 * Meta Lead Ads — funciones PURAS (sin BD ni red) para verificar la firma del
 * webhook, mapear el lead de la Graph API y normalizar teléfonos.
 * Todo lo de aquí está cubierto por tests unitarios.
 */

import { createHmac, timingSafeEqual } from "node:crypto";

// ── Tipos de Meta ─────────────────────────────────────────────────────────────

/** Payload del webhook `leadgen` (objeto "page"). */
export interface MetaLeadgenWebhookPayload {
  object?: string;
  entry?: Array<{
    id?: string;
    time?: number;
    changes?: Array<{
      field?: string;
      value?: {
        leadgen_id?: string;
        page_id?: string;
        form_id?: string;
        ad_id?: string;
        adgroup_id?: string;
        created_time?: number;
      };
    }>;
  }>;
}

export interface LeadgenEvent {
  leadgenId: string;
  pageId: string;
  formId?: string;
  adId?: string;
  createdTime?: number;
}

/** Respuesta de GET /{leadgen_id} en la Graph API. */
export interface MetaLeadDetails {
  id: string;
  created_time?: string;
  field_data?: Array<{ name: string; values?: string[] }>;
  custom_disclaimer_responses?: Array<{ checkbox_key?: string; is_checked?: string | boolean }>;
  ad_id?: string;
  ad_name?: string;
  adset_id?: string;
  campaign_id?: string;
  campaign_name?: string;
  form_id?: string;
}

export interface MappedLead {
  fullName: string | null;
  phone: string | null;
  email: string | null;
  answers: Record<string, string>;
  whatsappConsent: boolean;
}

// ── Firma X-Hub-Signature-256 ─────────────────────────────────────────────────

/** true solo si la cabecera coincide con HMAC-SHA256(appSecret, rawBody). */
export function verifyMetaSignature(
  rawBody: Buffer | undefined,
  signatureHeader: string | undefined,
  appSecret: string | undefined,
): boolean {
  if (!rawBody || !signatureHeader || !appSecret) return false;
  const expected = "sha256=" + createHmac("sha256", appSecret).update(rawBody).digest("hex");
  const a = Buffer.from(signatureHeader);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

// ── Extracción de eventos del webhook ─────────────────────────────────────────

export function extractLeadgenEvents(payload: MetaLeadgenWebhookPayload | null | undefined): LeadgenEvent[] {
  if (!payload || payload.object !== "page") return [];
  const events: LeadgenEvent[] = [];
  for (const entry of payload.entry ?? []) {
    for (const change of entry.changes ?? []) {
      if (change.field !== "leadgen") continue;
      const v = change.value;
      const leadgenId = v?.leadgen_id ? String(v.leadgen_id) : "";
      const pageId = v?.page_id ? String(v.page_id) : entry.id ? String(entry.id) : "";
      if (!leadgenId || !pageId) continue;
      events.push({
        leadgenId,
        pageId,
        formId: v?.form_id ? String(v.form_id) : undefined,
        adId: v?.ad_id ? String(v.ad_id) : undefined,
        createdTime: typeof v?.created_time === "number" ? v.created_time : undefined,
      });
    }
  }
  return events;
}

// ── Teléfonos ─────────────────────────────────────────────────────────────────

/**
 * Normaliza a E.164. Si el número no trae prefijo internacional y parece un
 * número español (9 dígitos empezando por 6, 7, 8 o 9) se le añade +34
 * (o el prefijo por defecto indicado). Devuelve null si no parece un teléfono.
 */
export function normalizePhoneE164(raw: string | null | undefined, defaultCountryCode = "34"): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  let digits = trimmed.replace(/\D/g, "");
  if (!digits) return null;
  if (trimmed.startsWith("+")) {
    // ya trae prefijo internacional
  } else if (digits.startsWith("00")) {
    digits = digits.slice(2);
  } else if (digits.length === 9 && /^[6789]/.test(digits)) {
    digits = defaultCountryCode + digits;
  }
  if (digits.length < 8 || digits.length > 15) return null;
  return "+" + digits;
}

// ── Mapeo de field_data ───────────────────────────────────────────────────────

const NAME_KEYS = ["full_name", "nombre_completo", "nombre", "name"];
const FIRST_NAME_KEYS = ["first_name", "nombre"];
const LAST_NAME_KEYS = ["last_name", "apellidos", "apellido"];
const PHONE_KEYS = ["phone_number", "phone", "telefono", "teléfono", "movil", "móvil", "whatsapp"];
const EMAIL_KEYS = ["email", "correo", "correo_electronico", "correo_electrónico"];

const TRUTHY = new Set(["1", "true", "si", "sí", "yes", "acepto", "de acuerdo", "ok"]);

function firstValue(map: Map<string, string>, keys: string[]): string | null {
  for (const k of keys) {
    const v = map.get(k);
    if (v && v.trim()) return v.trim();
  }
  return null;
}

function isTruthy(value: unknown): boolean {
  if (value === true) return true;
  if (typeof value !== "string") return false;
  return TRUTHY.has(value.trim().toLowerCase());
}

/**
 * Convierte el lead de la Graph API en los campos del CRM.
 *
 * Consentimiento de WhatsApp (RGPD): se considera dado si
 *  - el campo indicado en `consentFieldKey` (config del tenant) es afirmativo, o
 *  - sin `consentFieldKey`: cualquier pregunta cuyo nombre contenga "whatsapp"
 *    o "consent" con respuesta afirmativa, o
 *  - cualquier casilla de aviso legal personalizado (custom disclaimer) marcada
 *    cuya clave contenga "whatsapp" o "consent".
 */
export function mapLeadFields(lead: MetaLeadDetails, consentFieldKey?: string | null): MappedLead {
  const fields = new Map<string, string>();
  for (const f of lead.field_data ?? []) {
    if (!f?.name) continue;
    fields.set(f.name.trim().toLowerCase(), (f.values ?? []).join(", "));
  }

  let fullName = firstValue(fields, NAME_KEYS.filter((k) => k !== "nombre")) ?? null;
  if (!fullName) {
    const first = firstValue(fields, FIRST_NAME_KEYS);
    const last = firstValue(fields, LAST_NAME_KEYS);
    fullName = [first, last].filter(Boolean).join(" ") || null;
  }

  const phone = normalizePhoneE164(firstValue(fields, PHONE_KEYS));
  const emailRaw = firstValue(fields, EMAIL_KEYS);
  const email = emailRaw && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailRaw) ? emailRaw.toLowerCase() : null;

  const used = new Set([...NAME_KEYS, ...FIRST_NAME_KEYS, ...LAST_NAME_KEYS, ...PHONE_KEYS, ...EMAIL_KEYS]);
  const answers: Record<string, string> = {};
  for (const [k, v] of fields) {
    if (!used.has(k)) answers[k] = v;
  }

  let whatsappConsent = false;
  const key = consentFieldKey?.trim().toLowerCase();
  if (key) {
    whatsappConsent = isTruthy(fields.get(key)) ||
      (lead.custom_disclaimer_responses ?? []).some((d) => d.checkbox_key?.toLowerCase() === key && isTruthy(d.is_checked));
  } else {
    for (const [k, v] of fields) {
      if ((k.includes("whatsapp") || k.includes("consent")) && isTruthy(v)) whatsappConsent = true;
    }
    for (const d of lead.custom_disclaimer_responses ?? []) {
      const ck = (d.checkbox_key ?? "").toLowerCase();
      if ((ck.includes("whatsapp") || ck.includes("consent")) && isTruthy(d.is_checked)) whatsappConsent = true;
    }
  }

  return { fullName, phone, email, answers, whatsappConsent };
}

/** Texto legible de las respuestas del formulario para la ficha del CRM (y para AVA). */
export function formatAnswersForNotes(answers: Record<string, string>, campaignName?: string | null, adName?: string | null): string {
  const lines = ["Lead de anuncio (Meta Lead Ads)"];
  if (campaignName) lines.push(`Campaña: ${campaignName}`);
  if (adName) lines.push(`Anuncio: ${adName}`);
  const entries = Object.entries(answers);
  if (entries.length) {
    lines.push("Respuestas del formulario:");
    for (const [k, v] of entries) lines.push(`- ${k.replace(/_/g, " ")}: ${v}`);
  }
  return lines.join("\n");
}
