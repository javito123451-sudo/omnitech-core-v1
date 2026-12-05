import { describe, it, expect } from "vitest";
import { createHmac } from "node:crypto";
import {
  verifyMetaSignature,
  extractLeadgenEvents,
  normalizePhoneE164,
  mapLeadFields,
  formatAnswersForNotes,
} from "../mapper";

describe("verifyMetaSignature", () => {
  const secret = "app-secret-test";
  const body = Buffer.from(JSON.stringify({ object: "page", entry: [] }));
  const sign = (b: Buffer, s = secret) => "sha256=" + createHmac("sha256", s).update(b).digest("hex");

  it("acepta una firma correcta", () => {
    expect(verifyMetaSignature(body, sign(body), secret)).toBe(true);
  });
  it("rechaza firma de otro secreto, cuerpo alterado o datos ausentes", () => {
    expect(verifyMetaSignature(body, sign(body, "otro"), secret)).toBe(false);
    expect(verifyMetaSignature(Buffer.from("{}"), sign(body), secret)).toBe(false);
    expect(verifyMetaSignature(undefined, sign(body), secret)).toBe(false);
    expect(verifyMetaSignature(body, undefined, secret)).toBe(false);
    expect(verifyMetaSignature(body, sign(body), undefined)).toBe(false);
    expect(verifyMetaSignature(body, "sha256=corta", secret)).toBe(false);
  });
});

describe("extractLeadgenEvents", () => {
  it("extrae solo los cambios leadgen de objetos page", () => {
    const events = extractLeadgenEvents({
      object: "page",
      entry: [{
        id: "111",
        changes: [
          { field: "leadgen", value: { leadgen_id: "L1", page_id: "111", form_id: "F1", ad_id: "A1", created_time: 1_700_000_000 } },
          { field: "feed", value: { leadgen_id: "X" } },
          { field: "leadgen", value: { leadgen_id: "L2" } }, // page_id cae al entry.id
          { field: "leadgen", value: {} },                    // sin leadgen_id → ignorado
        ],
      }],
    });
    expect(events).toEqual([
      { leadgenId: "L1", pageId: "111", formId: "F1", adId: "A1", createdTime: 1_700_000_000 },
      { leadgenId: "L2", pageId: "111", formId: undefined, adId: undefined, createdTime: undefined },
    ]);
  });
  it("ignora otros objetos y payloads vacíos", () => {
    expect(extractLeadgenEvents({ object: "whatsapp_business_account", entry: [] })).toEqual([]);
    expect(extractLeadgenEvents(null)).toEqual([]);
  });
});

describe("normalizePhoneE164", () => {
  it("normaliza formatos habituales", () => {
    expect(normalizePhoneE164("+34 612 345 678")).toBe("+34612345678");
    expect(normalizePhoneE164("612345678")).toBe("+34612345678");
    expect(normalizePhoneE164("0034612345678")).toBe("+34612345678");
    expect(normalizePhoneE164("+593 99 123 4567")).toBe("+593991234567");
  });
  it("devuelve null para basura", () => {
    expect(normalizePhoneE164("")).toBeNull();
    expect(normalizePhoneE164("abc")).toBeNull();
    expect(normalizePhoneE164("123")).toBeNull();
    expect(normalizePhoneE164(null)).toBeNull();
  });
});

describe("mapLeadFields", () => {
  const base = {
    id: "L1",
    field_data: [
      { name: "full_name", values: ["Ana García"] },
      { name: "phone_number", values: ["+34612345678"] },
      { name: "email", values: ["ANA@Example.com"] },
      { name: "¿qué_tratamiento_te_interesa?", values: ["Implantes"] },
    ],
  };

  it("mapea nombre, teléfono, email y el resto como respuestas", () => {
    const m = mapLeadFields(base);
    expect(m.fullName).toBe("Ana García");
    expect(m.phone).toBe("+34612345678");
    expect(m.email).toBe("ana@example.com");
    expect(m.answers).toEqual({ "¿qué_tratamiento_te_interesa?": "Implantes" });
    expect(m.whatsappConsent).toBe(false);
  });

  it("compone first_name + last_name y descarta emails inválidos", () => {
    const m = mapLeadFields({ id: "L", field_data: [
      { name: "first_name", values: ["Luis"] },
      { name: "last_name", values: ["Pérez"] },
      { name: "email", values: ["no-es-email"] },
    ] });
    expect(m.fullName).toBe("Luis Pérez");
    expect(m.email).toBeNull();
  });

  it("detecta consentimiento por pregunta o casilla legal", () => {
    expect(mapLeadFields({ id: "L", field_data: [{ name: "acepto_whatsapp", values: ["Sí"] }] }).whatsappConsent).toBe(true);
    expect(mapLeadFields({ id: "L", custom_disclaimer_responses: [{ checkbox_key: "consent_whatsapp", is_checked: "1" }] }).whatsappConsent).toBe(true);
    expect(mapLeadFields({ id: "L", custom_disclaimer_responses: [{ checkbox_key: "consent_whatsapp", is_checked: "0" }] }).whatsappConsent).toBe(false);
  });

  it("con consentFieldKey solo cuenta ese campo", () => {
    const lead = { id: "L", field_data: [
      { name: "acepto_whatsapp", values: ["Sí"] },
      { name: "contacto_ok", values: ["no"] },
    ] };
    expect(mapLeadFields(lead, "contacto_ok").whatsappConsent).toBe(false);
    expect(mapLeadFields(lead, "acepto_whatsapp").whatsappConsent).toBe(true);
  });
});

describe("formatAnswersForNotes", () => {
  it("incluye campaña, anuncio y respuestas", () => {
    const txt = formatAnswersForNotes({ tratamiento_deseado: "Ortodoncia" }, "Implantes Madrid", "Reel 1");
    expect(txt).toContain("Campaña: Implantes Madrid");
    expect(txt).toContain("Anuncio: Reel 1");
    expect(txt).toContain("- tratamiento deseado: Ortodoncia");
  });
});
