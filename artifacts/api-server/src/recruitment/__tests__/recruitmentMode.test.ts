// Modo reclutamiento — lógica pura (sin BD): detección de intención, salida
// al modo comercial, cálculo de huecos de entrevista y resumen para Paco.
import { describe, it, expect } from "vitest";
import {
  detectRecruitmentIntent,
  detectCommercialExit,
  decideMode,
  buildRecruitmentSystemPrompt,
} from "../recruitmentMode";
import { computeInterviewSlots, formatCandidateSummary } from "../../skills/recruitmentSkills";

describe("detectRecruitmentIntent", () => {
  it.each([
    "Hola, vengo por el anuncio de Milanuncios",
    "Buenas, ¿sigue disponible el puesto?",
    "Me interesa el trabajo de montador de cocinas",
    "Soy carpintero y busco trabajo",
    "¿Seguís buscando gente para montar cocinas?",
    "Hola, vi el anuncio de trabajo",
    "Quería información sobre la oferta de empleo",
    "Hola, soy AYUDANTE con experiencia",
    "Te escribo por lo de la carpinteria",
  ])("detecta candidato: %s", (msg) => {
    expect(detectRecruitmentIntent(msg)).toBe(true);
  });

  it.each([
    "Hola, vi vuestro anuncio en Facebook",
    "Quiero información de AVA para mi clínica",
    "¿Cuánto cuesta el plan Professional?",
    "Tengo una entrevista con un cliente mañana, ¿podéis agendar una demo?",
    "Me gustaría reservar una cita",
    "hola",
  ])("NO lo confunde con un candidato: %s", (msg) => {
    expect(detectRecruitmentIntent(msg)).toBe(false);
  });
});

describe("decideMode", () => {
  it("entra en reclutamiento con intención clara", () => {
    expect(decideMode(null, "Vengo por el anuncio de ayudante de montador")).toBe("recruitment");
  });

  it.each([
    "Juan",
    "Vivo en Vallecas",
    "vale, perfecto",
    "Sí, tengo carnet",
    "La app de Milanuncios no me deja mandar fotos",
    "¿Cuánto se cobra?",
  ])("se mantiene en reclutamiento aunque no repita palabras clave: %s", (msg) => {
    expect(decideMode("recruitment", msg)).toBe("recruitment");
  });

  it.each([
    "Por cierto, ¿cuánto cuesta vuestro software para mi negocio?",
    "¿Esto de OmniTech qué es?",
    "Quiero un chatbot así para mi empresa",
  ])("sale a comercial si pregunta claramente por el software: %s", (msg) => {
    expect(detectCommercialExit(msg)).toBe(true);
    expect(decideMode("recruitment", msg)).toBe("commercial");
  });

  it("no entra en reclutamiento si a la vez pregunta por el software", () => {
    expect(decideMode(null, "Quiero un ayudante virtual para mi clínica")).toBe("commercial");
  });

  it("sin palabras clave sigue en comercial", () => {
    expect(decideMode(null, "Quiero agendar una demo")).toBe("commercial");
    expect(decideMode("commercial", "Juan")).toBe("commercial");
  });
});

describe("buildRecruitmentSystemPrompt", () => {
  const prompt = buildRecruitmentSystemPrompt({ channelLabel: "WhatsApp", dateBlock: "\n\nFECHA" });

  it("se presenta como el equipo de montaje y prohíbe mencionar el producto", () => {
    expect(prompt).toContain("equipo de montaje");
    expect(prompt).toMatch(/NUNCA menciones OmniTech/);
  });

  it("incluye las reglas del puesto", () => {
    expect(prompt).toContain("Eso lo vemos en la entrevista con Paco");
    expect(prompt).toContain("NO hacemos carga y descarga");
    expect(prompt).toContain("Entrevista ayudante montador");
    expect(prompt).toContain("Te dejo en la lista de espera y te escribimos en unos días");
    expect(prompt).toContain("Esta semana estamos haciendo entrevistas. Te propongo día y hora");
  });
});

describe("computeInterviewSlots", () => {
  const hours = ["10:00", "11:00", "12:00", "17:00", "18:00"];

  it("salta huecos ocupados, con menos de 2 h de margen y fines de semana; máx. 2 por día", () => {
    // Lunes 30/11/2026 08:00 Madrid (07:00 UTC). Ocupado el lunes 10:00-10:30.
    const now = new Date("2026-11-30T07:00:00Z");
    const busy = [{ start: new Date("2026-11-30T09:00:00Z"), end: new Date("2026-11-30T09:30:00Z") }];
    const slots = computeInterviewSlots({ now, daysAhead: 7, hours, busy, limit: 6 });

    expect(slots.map((s) => `${s.date} ${s.start_time}`)).toEqual([
      "2026-11-30 11:00", "2026-11-30 12:00",
      "2026-12-01 10:00", "2026-12-01 11:00",
      "2026-12-02 10:00", "2026-12-02 11:00",
    ]);
    expect(slots[0]!.label).toMatch(/lunes, 30 de noviembre de 2026 a las 11:00/);
  });

  it("un viernes por la tarde salta al lunes siguiente", () => {
    const now = new Date("2026-12-04T17:00:00Z"); // viernes 18:00 Madrid
    const slots = computeInterviewSlots({ now, daysAhead: 7, hours, busy: [], limit: 2 });
    expect(slots.map((s) => s.date)).toEqual(["2026-12-07", "2026-12-07"]);
  });
});

describe("formatCandidateSummary", () => {
  it("incluye todos los datos y el estado", () => {
    const text = formatCandidateSummary({
      name: "Juan Pérez", contact: "+34600111222", channelLabel: "WhatsApp",
      zone: "Vallecas", experience: "2 años montando cocinas", powerTools: "Sí, todas",
      drivingLicense: "Sí", availability: "Jornada completa, ya", email: null,
      status: "entrevista_agendada", appointmentLabel: "martes, 1 de diciembre de 2026 a las 10:00 (cita #7)",
    });
    expect(text).toContain("Nuevo candidato — Ayudante de montador");
    expect(text).toContain("Juan Pérez");
    expect(text).toContain("+34600111222 (WhatsApp)");
    expect(text).toContain("✅ Entrevista agendada — martes, 1 de diciembre de 2026 a las 10:00 (cita #7)");
    expect(text).not.toContain("Email:");
  });
});

// ── v2: lugar, recordatorio y anti-duplicados ───────────────────────────────
import { isReminderDue, buildReminderText } from "../interviewReminders";
import { alreadyProcessedInbound, LOCATION_FALLBACK_REPLY } from "../recruitmentMode";

describe("lugar de la entrevista en el prompt", () => {
  it("sin RECRUITMENT_INTERVIEW_LOCATION no inventa: usa la frase fija", () => {
    delete process.env["RECRUITMENT_INTERVIEW_LOCATION"];
    const p = buildRecruitmentSystemPrompt({ channelLabel: "WhatsApp", dateBlock: "" });
    expect(p).toContain(LOCATION_FALLBACK_REPLY);
    expect(p).toContain("Nunca inventes oficinas");
  });
  it("con la variable, da esa dirección", () => {
    process.env["RECRUITMENT_INTERVIEW_LOCATION"] = "Calle Falsa 123, Madrid";
    const p = buildRecruitmentSystemPrompt({ channelLabel: "WhatsApp", dateBlock: "" });
    expect(p).toContain("Calle Falsa 123, Madrid");
    delete process.env["RECRUITMENT_INTERVIEW_LOCATION"];
  });
  it("prohíbe volver a agendar tras confirmar", () => {
    const p = buildRecruitmentSystemPrompt({ channelLabel: "WhatsApp", dateBlock: "" });
    expect(p).toContain("NO vuelvas a llamar a create_appointment");
  });
});

describe("isReminderDue", () => {
  // Entrevista martes 1/12/2026 10:00 Madrid = 09:00 UTC.
  const startTime = new Date("2026-12-01T09:00:00Z");
  const createdAt = new Date("2026-11-30T12:18:00Z"); // lunes 13:18 Madrid

  it("lunes 18:30 Madrid → sí (tarde anterior)", () => {
    expect(isReminderDue({ startTime, createdAt }, new Date("2026-11-30T17:30:00Z"))).toBe(true);
  });
  it("lunes 15:00 Madrid → todavía no", () => {
    expect(isReminderDue({ startTime, createdAt }, new Date("2026-11-30T14:00:00Z"))).toBe(false);
  });
  it("recién agendada (< 3 h) → no", () => {
    expect(isReminderDue({ startTime, createdAt: new Date("2026-11-30T16:00:00Z") }, new Date("2026-11-30T17:30:00Z"))).toBe(false);
  });
  it("martes 08:15 si no se recordó ayer → sí; con menos de 1 h → no", () => {
    expect(isReminderDue({ startTime, createdAt }, new Date("2026-12-01T07:15:00Z"))).toBe(true);
    expect(isReminderDue({ startTime, createdAt }, new Date("2026-12-01T08:30:00Z"))).toBe(false);
  });
  it("agendada hoy para hoy → no (ya se confirmó en la conversación)", () => {
    expect(isReminderDue({ startTime, createdAt: new Date("2026-12-01T06:00:00Z") }, new Date("2026-12-01T07:30:00Z"))).toBe(false);
  });
  it("entrevista dentro de 2 días → no", () => {
    expect(isReminderDue({ startTime: new Date("2026-12-02T09:00:00Z"), createdAt }, new Date("2026-11-30T17:30:00Z"))).toBe(false);
  });
});

describe("buildReminderText", () => {
  it("nombre, fecha, hora y frase de lugar", () => {
    delete process.env["RECRUITMENT_INTERVIEW_LOCATION"];
    const t = buildReminderText("Javi Pérez", new Date("2026-12-01T09:00:00Z"));
    expect(t).toContain("¡Hola, Javi!");
    expect(t).toContain("martes, 1 de diciembre de 2026 a las 10:00");
    expect(t).toContain(LOCATION_FALLBACK_REPLY);
    expect(t).not.toMatch(/omnitech|ava\b/i);
  });
});

describe("alreadyProcessedInbound", () => {
  it("el mismo id solo pasa una vez; sin id nunca se bloquea", () => {
    const key = `wa:test-${Math.random()}`;
    expect(alreadyProcessedInbound(key)).toBe(false);
    expect(alreadyProcessedInbound(key)).toBe(true);
    expect(alreadyProcessedInbound(null)).toBe(false);
    expect(alreadyProcessedInbound(undefined)).toBe(false);
  });
});

// ── Puesto de comercial ─────────────────────────────────────────────────────
import { detectSalesRecruitmentIntent, decideConversation, buildSalesRecruitmentPrompt } from "../recruitmentMode";

describe("puesto de comercial", () => {
  it.each([
    "Hola, vengo por el anuncio de comercial",
    "Me interesa el puesto de comercial",
    "Busco trabajo de vendedor",
    "Hola, vi la oferta de comerciales en Milanuncios",
    "Soy comercial y estoy interesado en el trabajo",
    "Hola buenas tardes vengo por en anuncios de comercial de  milanuncios", // mensaje real 02/12
    "Vi vuestras ofertas de comerciales",
  ])("detecta candidato a comercial: %s", (msg) => {
    expect(detectSalesRecruitmentIntent(msg)).toBe(true);
    expect(decideConversation({ mode: null, role: null }, msg)).toEqual({ mode: "recruitment", role: "comercial" });
  });

  it.each([
    "Quiero hablar con un comercial",
    "¿Me puede llamar un comercial?",
    "Quiero información de AVA para mi clínica",
    "Mis ventas han bajado, ¿AVA me ayuda?",
  ])("un cliente NO se confunde con candidato: %s", (msg) => {
    expect(decideConversation({ mode: null, role: null }, msg).mode).toBe("commercial");
  });

  it("el candidato a comercial puede preguntar por el software sin salir del modo", () => {
    const st = { mode: "recruitment" as const, role: "comercial" as const };
    for (const msg of ["¿Qué software vendéis?", "¿Es con inteligencia artificial?", "¿A qué empresas se vende?", "vale"]) {
      expect(decideConversation(st, msg)).toEqual({ mode: "recruitment", role: "comercial" });
    }
  });

  it("sale si pregunta por AVA para SU negocio", () => {
    expect(decideConversation({ mode: "recruitment", role: "comercial" }, "¿Cuánto cuesta para mi negocio?").mode).toBe("commercial");
  });

  it("el montador no se convierte en comercial por decir 'vale'", () => {
    expect(decideConversation({ mode: "recruitment", role: "montador" }, "vale").role).toBe("montador");
  });

  it("prompt del comercial: comisiones nunca inventadas y título propio", () => {
    const p = buildSalesRecruitmentPrompt({ channelLabel: "WhatsApp", dateBlock: "" });
    expect(p).toContain("puesto de COMERCIAL");
    expect(p).toContain("Eso lo vemos en la entrevista con Paco");
    expect(p).toContain("Entrevista comercial");
    expect(p).toContain('role = "comercial"');
  });

  it("resumen y recordatorio del comercial", () => {
    const t = formatCandidateSummary({
      role: "comercial", name: "Laura", contact: "+34600111222", channelLabel: "WhatsApp", zone: "Chamberí",
      experience: "3 años en telefonía", salesType: "puerta fría", vehicle: "sí", powerTools: null, drivingLicense: null,
      availability: "completa", email: null, status: "lista_espera", appointmentLabel: null,
    });
    expect(t).toContain("💼 Nuevo candidato — Comercial");
    expect(t).toContain("Tipo de venta: puerta fría");
    expect(t).not.toContain("Herramienta eléctrica");
    expect(buildReminderText("Laura", new Date("2026-12-03T09:00:00Z"), "comercial")).toContain("comercial de OmniTech Core");
  });
});
