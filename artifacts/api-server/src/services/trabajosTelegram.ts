/**
 * Omni Trabajos × Telegram — avisos a los grupos de los equipos y al responsable.
 *
 * Vinculación (sin escribir chat_id a mano):
 *   - El admin pulsa «Vincular Telegram» en un equipo → código T-XXXXXX (48 h).
 *   - Enlace https://t.me/<bot>?startgroup=<código>: Telegram deja elegir/crear el
 *     grupo, mete el bot y envía «/start <código>» en el grupo → queda vinculado.
 *   - También vale escribir «/vincular <código>» en el grupo.
 *   - El chat de avisos del responsable igual, con código A-XXXXXX y ?start=.
 *
 * Bot que se usa:
 *   - Bot propio de Trabajos si el workspace lo ha configurado (token cifrado en
 *     work_notify_settings, webhook /api/trabajos-bot/webhook/:secreto). Así los
 *     avisos no se mezclan con AVA.
 *   - Si no, el bot de Telegram del workspace (el de AVA). En ese caso los
 *     mensajes de grupos nunca pasan al flujo de AVA/CRM.
 *
 * Los avisos nunca bloquean ni rompen la petición que los provoca: se lanzan
 * después del commit y cualquier fallo solo se registra en integration_events.
 */
import { randomBytes, randomInt } from "node:crypto";
import {
  db, orgIntegrationsTable, workTeamsTable, workNotifySettingsTable, workOrdersTable,
  clientsTable, workOrderChecklistsTable, workOrderChecklistItemsTable, usersTable, organizationsTable,
  workTechniciansTable, workTeamTechniciansTable,
} from "@workspace/db";
import { and, asc, eq, gt, gte, inArray, lt, ne, notInArray, sql } from "drizzle-orm";
import { decryptCredentials, encryptCredentials, logIntegrationEvent } from "../utils/integrationCreds";

const TG = (token: string, method: string) => `https://api.telegram.org/bot${token}/${method}`;
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // sin 0/O/1/I
const CODE_TTL_MS = 48 * 60 * 60 * 1000;

export function publicAppUrl(): string {
  return (process.env["PUBLIC_URL"] || "https://www.omnitech-core.com").replace(/\/$/, "");
}

/** Token del bot de AVA del workspace (integración "telegram") o el global. */
async function getAvaBotToken(orgId: number): Promise<string | null> {
  const [conn] = await db.select({ credentialsEnc: orgIntegrationsTable.credentialsEnc }).from(orgIntegrationsTable)
    .where(and(eq(orgIntegrationsTable.orgId, orgId), eq(orgIntegrationsTable.integrationSlug, "telegram")));
  if (conn?.credentialsEnc) {
    const creds = decryptCredentials(conn.credentialsEnc);
    const t = creds["botToken"] ?? creds["token"] ?? creds["bot_token"];
    if (t) return t;
  }
  return process.env["TELEGRAM_BOT_TOKEN"] ?? null;
}

async function getDedicatedBot(orgId: number): Promise<{ token: string; username: string | null } | null> {
  const [s] = await db.select({ enc: workNotifySettingsTable.botTokenEnc, username: workNotifySettingsTable.botUsername })
    .from(workNotifySettingsTable).where(eq(workNotifySettingsTable.orgId, orgId));
  if (!s?.enc) return null;
  const token = decryptCredentials(s.enc)["botToken"];
  return token ? { token, username: s.username } : null;
}

/** Qué bot usa Omni Trabajos en este workspace: el propio si existe; si no, el de AVA. */
export async function getTrabajosBot(orgId: number): Promise<{ token: string; source: "trabajos" | "ava" } | null> {
  const dedicated = await getDedicatedBot(orgId);
  if (dedicated) return { token: dedicated.token, source: "trabajos" };
  const ava = await getAvaBotToken(orgId);
  return ava ? { token: ava, source: "ava" } : null;
}

export async function getOrgTelegramToken(orgId: number): Promise<string | null> {
  return (await getTrabajosBot(orgId))?.token ?? null;
}

async function getMe(token: string): Promise<{ id: number; username: string | null } | null> {
  try {
    const r = await fetch(TG(token, "getMe"));
    const d = await r.json() as { ok: boolean; result?: { id: number; username?: string; is_bot?: boolean } };
    return d.ok && d.result ? { id: d.result.id, username: d.result.username ?? null } : null;
  } catch { return null; }
}

export async function getBotUsername(orgId: number): Promise<string | null> {
  const dedicated = await getDedicatedBot(orgId);
  if (dedicated?.username) return dedicated.username;
  const token = dedicated?.token ?? await getAvaBotToken(orgId);
  return token ? (await getMe(token))?.username ?? null : null;
}

// ── Bot propio de Trabajos ───────────────────────────────────────────────────

export type SetBotResult =
  | { ok: true; username: string | null; unlinkedChats: number }
  | { ok: false; error: "invalid_token" | "same_as_ava_bot" | "bot_in_use_other_workspace" | "webhook_failed"; detail?: string };

/** El id del bot es la parte del token antes de «:». */
const botIdOf = (token: string) => token.split(":")[0] ?? "";
const tokenFrom = (enc: string | null, keys: string[]): string | null => {
  if (!enc) return null;
  try { const c = decryptCredentials(enc); for (const k of keys) if (c[k]) return c[k]!; } catch { /* credencial ilegible */ }
  return null;
};

/**
 * ¿Ese bot ya lo usa OTRO workspace (como bot de Trabajos o de AVA)? Telegram solo
 * admite un webhook por bot: reutilizarlo aquí dejaría sin avisos al otro workspace.
 */
async function botUsedByOtherWorkspace(orgId: number, botId: string): Promise<boolean> {
  const dedicated = await db.select({ enc: workNotifySettingsTable.botTokenEnc }).from(workNotifySettingsTable)
    .where(and(sql`${workNotifySettingsTable.orgId} <> ${orgId}`, sql`${workNotifySettingsTable.botTokenEnc} is not null`));
  if (dedicated.some((r) => botIdOf(tokenFrom(r.enc, ["botToken"]) ?? "") === botId)) return true;
  const ava = await db.select({ enc: orgIntegrationsTable.credentialsEnc }).from(orgIntegrationsTable)
    .where(and(sql`${orgIntegrationsTable.orgId} <> ${orgId}`, eq(orgIntegrationsTable.integrationSlug, "telegram")));
  return ava.some((r) => botIdOf(tokenFrom(r.enc, ["botToken", "token", "bot_token"]) ?? "") === botId);
}

/** Quita todos los chats vinculados (equipos y responsable): pertenecían al bot anterior. */
async function clearLinkedChats(orgId: number): Promise<number> {
  const teams = await db.update(workTeamsTable)
    .set({ telegramChatId: null, telegramChatTitle: null, telegramLinkedAt: null, telegramLinkCode: null, telegramLinkCodeExpiresAt: null })
    .where(and(eq(workTeamsTable.orgId, orgId), sql`${workTeamsTable.telegramChatId} is not null`))
    .returning({ id: workTeamsTable.id });
  const admin = await db.update(workNotifySettingsTable)
    .set({ adminChatId: null, adminChatTitle: null, adminLinkedAt: null, adminLinkCode: null, adminLinkCodeExpiresAt: null })
    .where(and(eq(workNotifySettingsTable.orgId, orgId), sql`${workNotifySettingsTable.adminChatId} is not null`))
    .returning({ orgId: workNotifySettingsTable.orgId });
  return teams.length + admin.length;
}

/**
 * Configura el bot propio de Trabajos: valida el token, comprueba que no es el
 * bot de AVA (le quitaría el webhook a AVA), registra el webhook y guarda el
 * token cifrado. Los chats vinculados con el bot anterior se desvinculan.
 */
export async function setTrabajosBot(orgId: number, rawToken: string, publicBase: string): Promise<SetBotResult> {
  const token = rawToken.trim();
  if (!/^\d{5,}:[A-Za-z0-9_-]{30,}$/.test(token)) return { ok: false, error: "invalid_token" };
  const me = await getMe(token);
  if (!me) return { ok: false, error: "invalid_token" };

  const avaToken = await getAvaBotToken(orgId);
  if (avaToken) {
    const ava = await getMe(avaToken);
    if (ava && ava.id === me.id) return { ok: false, error: "same_as_ava_bot" };
  }
  const envBot = process.env["TELEGRAM_BOT_TOKEN"];
  if (envBot && botIdOf(envBot) === botIdOf(token)) return { ok: false, error: "same_as_ava_bot" };
  if (await botUsedByOtherWorkspace(orgId, botIdOf(token))) return { ok: false, error: "bot_in_use_other_workspace" };

  const secret = randomBytes(24).toString("hex");
  const url = `${publicBase.replace(/\/$/, "")}/api/trabajos-bot/webhook/${secret}`;
  try {
    const r = await fetch(TG(token, "setWebhook"), {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url, allowed_updates: ["message"], drop_pending_updates: true }),
    });
    const d = await r.json() as { ok: boolean; description?: string };
    if (!d.ok) return { ok: false, error: "webhook_failed", detail: d.description };
  } catch (err) {
    return { ok: false, error: "webhook_failed", detail: String(err) };
  }

  const previous = await getDedicatedBot(orgId);
  const changed = previous?.token !== token;
  const unlinked = changed ? await clearLinkedChats(orgId) : 0;
  const values = { botTokenEnc: encryptCredentials({ botToken: token }), botUsername: me.username, botWebhookSecret: secret, updatedAt: new Date() };
  await db.insert(workNotifySettingsTable).values({ orgId, ...values })
    .onConflictDoUpdate({ target: workNotifySettingsTable.orgId, set: values });
  return { ok: true, username: me.username, unlinkedChats: unlinked };
}

/** Deja de usar el bot propio (vuelve al de AVA). Desvincula los chats. */
export async function removeTrabajosBot(orgId: number): Promise<{ unlinkedChats: number }> {
  const dedicated = await getDedicatedBot(orgId);
  if (dedicated) {
    await fetch(TG(dedicated.token, "deleteWebhook"), { method: "POST" }).catch(() => undefined);
  }
  await db.update(workNotifySettingsTable).set({ botTokenEnc: null, botUsername: null, botWebhookSecret: null, updatedAt: new Date() })
    .where(eq(workNotifySettingsTable.orgId, orgId));
  return { unlinkedChats: dedicated ? await clearLinkedChats(orgId) : 0 };
}

/** Workspace dueño de un secreto de webhook del bot propio. */
export async function orgForTrabajosBotSecret(secret: string): Promise<number | null> {
  if (!/^[a-f0-9]{48}$/.test(secret)) return null;
  const [s] = await db.select({ orgId: workNotifySettingsTable.orgId }).from(workNotifySettingsTable)
    .where(eq(workNotifySettingsTable.botWebhookSecret, secret));
  return s?.orgId ?? null;
}

export const escapeHtml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export type TgReplyMarkup = { inline_keyboard: Array<Array<{ text: string; url?: string; web_app?: { url: string } }>> };

export async function sendTelegramHtml(
  orgId: number, chatId: string, html: string, summary: string, replyMarkup?: TgReplyMarkup,
): Promise<{ ok: boolean; error?: string }> {
  const token = await getOrgTelegramToken(orgId);
  if (!token) return { ok: false, error: "telegram_not_configured" };
  try {
    const r = await fetch(TG(token, "sendMessage"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, text: html, parse_mode: "HTML", disable_web_page_preview: true, ...(replyMarkup ? { reply_markup: replyMarkup } : {}) }),
    });
    const d = await r.json() as { ok: boolean; description?: string };
    try {
      logIntegrationEvent({
        orgId, integrationSlug: "telegram", direction: "outbound",
        eventType: d.ok ? "trabajos_notify" : "trabajos_notify_failed", status: d.ok ? "processed" : "error",
        summary, errorMessage: d.ok ? undefined : d.description,
      });
    } catch { /* el registro nunca debe romper el aviso */ }
    return d.ok ? { ok: true } : { ok: false, error: d.description ?? "telegram_error" };
  } catch (err) {
    return { ok: false, error: String(err) };
  }
}

// ── Códigos de vinculación ───────────────────────────────────────────────────

function newCode(prefix: "T" | "A" | "W"): string {
  let s = "";
  for (let i = 0; i < 6; i++) s += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
  return `${prefix}-${s}`;
}

// ── Técnicos sin cuenta (Mini App) ───────────────────────────────────────────

/** URL de la Mini App de Trabajos (la abre Telegram con initData firmado). */
export function miniAppUrl(orgId: number, orderId?: number): string {
  return `${publicAppUrl()}/tg/trabajos${orderId ? `/${orderId}` : ""}?org=${orgId}`;
}

export async function createTechnicianLinkCode(technicianId: number): Promise<{ code: string; expiresAt: Date }> {
  const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000); // se envía por WhatsApp: una semana
  for (let attempt = 0; attempt < 5; attempt++) {
    const code = newCode("W");
    try {
      await db.update(workTechniciansTable).set({ linkCode: code, linkCodeExpiresAt: expiresAt }).where(eq(workTechniciansTable.id, technicianId));
      return { code, expiresAt };
    } catch { /* colisión: reintenta */ }
  }
  throw new Error("could_not_generate_code");
}

async function technicianForTelegramUser(orgId: number, tgUserId: string) {
  const [t] = await db.select().from(workTechniciansTable)
    .where(and(eq(workTechniciansTable.orgId, orgId), eq(workTechniciansTable.telegramUserId, tgUserId), eq(workTechniciansTable.active, true)));
  return t ?? null;
}

async function technicianTeamIds(technicianId: number): Promise<number[]> {
  const rows = await db.select({ id: workTeamTechniciansTable.teamId }).from(workTeamTechniciansTable)
    .where(eq(workTeamTechniciansTable.technicianId, technicianId));
  return rows.map((r) => r.id);
}

async function setMiniAppMenuButton(orgId: number, chatId: string): Promise<void> {
  const token = await getOrgTelegramToken(orgId);
  if (!token) return;
  await fetch(TG(token, "setChatMenuButton"), {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, menu_button: { type: "web_app", text: "Mis trabajos", web_app: { url: miniAppUrl(orgId) } } }),
  }).catch(() => undefined);
}

const openAppButton = (orgId: number, text = "📋 Mis trabajos", orderId?: number): TgReplyMarkup =>
  ({ inline_keyboard: [[{ text, web_app: { url: miniAppUrl(orgId, orderId) } }]] });

/** Lista de hoy y próximos 7 días para un técnico (texto del bot). */
async function technicianAgendaHtml(orgId: number, technicianId: number): Promise<string> {
  const teams = await technicianTeamIds(technicianId);
  if (!teams.length) return "Todavía no estás en ningún equipo. Pide a tu responsable que te añada.";
  const tz = await orgTimezone(orgId);
  const from = new Date(); from.setHours(0, 0, 0, 0);
  const to = new Date(from.getTime() + 8 * 86_400_000);
  const rows = await db.select({ id: workOrdersTable.id, title: workOrdersTable.title, scheduledAt: workOrdersTable.scheduledAt, address: workOrdersTable.address, status: workOrdersTable.status })
    .from(workOrdersTable)
    .where(and(eq(workOrdersTable.orgId, orgId), inArray(workOrdersTable.assignedTeamId, teams),
      notInArray(workOrdersTable.status, ["completado", "cancelado"]),
      gte(workOrdersTable.scheduledAt, from), lt(workOrdersTable.scheduledAt, to)))
    .orderBy(asc(workOrdersTable.scheduledAt)).limit(15);
  if (!rows.length) return "No tienes trabajos programados para los próximos días. 👌";
  return ["📋 <b>Tus próximos trabajos</b>", ...rows.map((r) =>
    `\n• <b>${fmtWhen(r.scheduledAt, tz)}</b> — ${escapeHtml(r.title)}${r.address ? `\n  📍 ${escapeHtml(r.address)}` : ""}`)].join("\n");
}

export async function createTeamLinkCode(teamId: number): Promise<{ code: string; expiresAt: Date }> {
  const expiresAt = new Date(Date.now() + CODE_TTL_MS);
  for (let attempt = 0; attempt < 5; attempt++) {
    const code = newCode("T");
    try {
      await db.update(workTeamsTable).set({ telegramLinkCode: code, telegramLinkCodeExpiresAt: expiresAt }).where(eq(workTeamsTable.id, teamId));
      return { code, expiresAt };
    } catch { /* colisión del índice único: reintenta */ }
  }
  throw new Error("could_not_generate_code");
}

export async function createAdminLinkCode(orgId: number): Promise<{ code: string; expiresAt: Date }> {
  const expiresAt = new Date(Date.now() + CODE_TTL_MS);
  for (let attempt = 0; attempt < 5; attempt++) {
    const code = newCode("A");
    try {
      await db.insert(workNotifySettingsTable).values({ orgId, adminLinkCode: code, adminLinkCodeExpiresAt: expiresAt })
        .onConflictDoUpdate({ target: workNotifySettingsTable.orgId, set: { adminLinkCode: code, adminLinkCodeExpiresAt: expiresAt, updatedAt: new Date() } });
      return { code, expiresAt };
    } catch { /* colisión: reintenta */ }
  }
  throw new Error("could_not_generate_code");
}

// ── Entrada desde el webhook del bot ─────────────────────────────────────────

export interface TrabajosTgMessage {
  text?: string;
  chat: { id: number | string; type?: string; title?: string; first_name?: string; username?: string };
  from?: { id?: number | string; first_name?: string; username?: string };
}

const CODE_RE = /\b([TAW]-[A-Z0-9]{6})\b/i;
const FICHA_RE = /\bF-(\d{1,10})\b/;

/**
 * Procesa los mensajes que le tocan a Omni Trabajos. Devuelve true si el mensaje
 * se ha consumido y NO debe seguir al flujo de AVA/CRM:
 *   - /vincular <código> o /start <código> (con o sin @bot) → vincula el chat.
 *   - /desvincular en un grupo vinculado → lo desvincula.
 *   - Cualquier mensaje de un grupo/supergrupo → nunca va al CRM.
 */
export async function handleTrabajosTelegramMessage(orgId: number, msg: TrabajosTgMessage, via: "ava" | "trabajos" = "ava"): Promise<boolean> {
  const isGroup = msg.chat.type === "group" || msg.chat.type === "supergroup";
  // Si el workspace tiene bot propio de Trabajos, el bot de AVA no vincula nada:
  // un chat vinculado por AVA no recibiría los avisos (salen por el otro bot).
  if (via === "ava" && await getDedicatedBot(orgId)) return isGroup;
  const text = (msg.text ?? "").trim();
  const cmd = text.match(/^\/(\w+)(?:@\w+)?(?:\s+(.*))?$/s);
  const chatId = String(msg.chat.id);
  const chatTitle = msg.chat.title ?? (msg.chat.first_name ? `Chat con ${msg.chat.first_name}` : msg.chat.username ?? chatId);

  const linkCode = cmd && ["vincular", "start"].includes(cmd[1]!.toLowerCase()) ? (cmd[2] ?? "").match(CODE_RE) : null;
  if (cmd && cmd[1]!.toLowerCase() === "vincular" && !linkCode) {
    await sendTelegramHtml(orgId, chatId, "Escribe el código que te da OmniTech, por ejemplo: <code>/vincular T-AB12CD</code>", "trabajos: vincular sin código");
    return true;
  }
  if (linkCode) {
    const m = linkCode;
    const code = m[1]!.toUpperCase();
    const now = new Date();

    if (code.startsWith("W-")) {
      if (isGroup) {
        await sendTelegramHtml(orgId, chatId, "Este enlace es personal: ábrelo en tu chat privado con el bot.", "trabajos: código de técnico en grupo");
        return true;
      }
      const tgUserId = msg.from?.id != null ? String(msg.from.id) : chatId;
      const [tech] = await db.select().from(workTechniciansTable)
        .where(and(eq(workTechniciansTable.orgId, orgId), eq(workTechniciansTable.linkCode, code), gt(workTechniciansTable.linkCodeExpiresAt, now)));
      if (!tech) {
        await sendTelegramHtml(orgId, chatId, "❌ Enlace no válido o caducado. Pide a tu responsable que te mande uno nuevo.", "trabajos: código de técnico inválido");
        return true;
      }
      // Un Telegram = un técnico por workspace: si ya estaba en otro técnico, se libera.
      await db.update(workTechniciansTable).set({ telegramUserId: null, telegramUsername: null, telegramLinkedAt: null })
        .where(and(eq(workTechniciansTable.orgId, orgId), eq(workTechniciansTable.telegramUserId, tgUserId), ne(workTechniciansTable.id, tech.id)));
      await db.update(workTechniciansTable).set({
        telegramUserId: tgUserId, telegramUsername: msg.from?.username ?? null, telegramLinkedAt: now,
        linkCode: null, linkCodeExpiresAt: null,
      }).where(eq(workTechniciansTable.id, tech.id));
      await setMiniAppMenuButton(orgId, chatId);
      await sendTelegramHtml(orgId, chatId,
        `👋 Hola, <b>${escapeHtml(tech.name)}</b>. Ya estás dado de alta.\n\nAquí puedes ver tus trabajos, marcar el checklist, subir fotos y cerrar cada trabajo. Pulsa el botón o escribe /hoy.`,
        `trabajos: técnico vinculado ${tech.name}`, openAppButton(orgId));
      return true;
    }

    if (code.startsWith("T-")) {
      const [team] = await db.select().from(workTeamsTable)
        .where(and(eq(workTeamsTable.orgId, orgId), eq(workTeamsTable.telegramLinkCode, code), gt(workTeamsTable.telegramLinkCodeExpiresAt, now)));
      if (!team) {
        await sendTelegramHtml(orgId, chatId, "❌ Código no válido o caducado. Genera uno nuevo en OmniTech → Trabajos → Equipos.", "trabajos: código de equipo inválido");
        return true;
      }
      await db.update(workTeamsTable).set({
        telegramChatId: chatId, telegramChatTitle: chatTitle, telegramLinkedAt: now,
        telegramLinkCode: null, telegramLinkCodeExpiresAt: null,
      }).where(eq(workTeamsTable.id, team.id));
      await sendTelegramHtml(orgId, chatId,
        `✅ Este chat queda vinculado al equipo <b>${escapeHtml(team.name)}</b>.\nAquí llegarán los trabajos que se le asignen, los cambios de fecha y las cancelaciones.`,
        `trabajos: grupo vinculado a ${team.name}`);
      return true;
    }

    const [settings] = await db.select().from(workNotifySettingsTable)
      .where(and(eq(workNotifySettingsTable.orgId, orgId), eq(workNotifySettingsTable.adminLinkCode, code), gt(workNotifySettingsTable.adminLinkCodeExpiresAt, now)));
    if (!settings) {
      await sendTelegramHtml(orgId, chatId, "❌ Código no válido o caducado. Genera uno nuevo en OmniTech → Trabajos → Equipos.", "trabajos: código de admin inválido");
      return true;
    }
    await db.update(workNotifySettingsTable).set({
      adminChatId: chatId, adminChatTitle: chatTitle, adminLinkedAt: now,
      adminLinkCode: null, adminLinkCodeExpiresAt: null, updatedAt: now,
    }).where(eq(workNotifySettingsTable.orgId, orgId));
    await sendTelegramHtml(orgId, chatId, "✅ Listo. Aquí te avisaré cuando un equipo complete un trabajo.", "trabajos: chat de admin vinculado");
    return true;
  }

  if (cmd && cmd[1]!.toLowerCase() === "desvincular" && isGroup) {
    const [team] = await db.select({ id: workTeamsTable.id, name: workTeamsTable.name }).from(workTeamsTable)
      .where(and(eq(workTeamsTable.orgId, orgId), eq(workTeamsTable.telegramChatId, chatId)));
    if (team) {
      await db.update(workTeamsTable).set({ telegramChatId: null, telegramChatTitle: null, telegramLinkedAt: null }).where(eq(workTeamsTable.id, team.id));
      await sendTelegramHtml(orgId, chatId, `Grupo desvinculado del equipo <b>${escapeHtml(team.name)}</b>. Ya no llegarán avisos aquí.`, `trabajos: grupo desvinculado de ${team.name}`);
    }
    return true;
  }

  // Técnico vinculado: /start F-<id> (botón del aviso del grupo), /hoy, /trabajos, /start.
  if (!isGroup && cmd && msg.from?.id != null) {
    const name = cmd[1]!.toLowerCase();
    const tech = ["start", "hoy", "trabajos"].includes(name) ? await technicianForTelegramUser(orgId, String(msg.from.id)) : null;
    if (tech) {
      const f = (cmd[2] ?? "").match(FICHA_RE);
      if (name === "start" && f) {
        const orderId = Number(f[1]);
        const teams = await technicianTeamIds(tech.id);
        const [o] = teams.length ? await db.select({ id: workOrdersTable.id, title: workOrdersTable.title }).from(workOrdersTable)
          .where(and(eq(workOrdersTable.id, orderId), eq(workOrdersTable.orgId, orgId), inArray(workOrdersTable.assignedTeamId, teams))) : [];
        if (!o) { await sendTelegramHtml(orgId, chatId, "Ese trabajo no está asignado a tu equipo.", "trabajos: ficha no visible"); return true; }
        await sendTelegramHtml(orgId, chatId, `🛠 <b>${escapeHtml(o.title)}</b>`, `trabajos: abrir ficha #${o.id}`, openAppButton(orgId, "📲 Abrir la ficha", o.id));
        return true;
      }
      await setMiniAppMenuButton(orgId, chatId);
      await sendTelegramHtml(orgId, chatId, await technicianAgendaHtml(orgId, tech.id), "trabajos: agenda del técnico", openAppButton(orgId));
      return true;
    }
  }

  // Los grupos (de equipo o no) nunca entran en el flujo de clientes de AVA.
  return isGroup;
}

// ── Avisos ───────────────────────────────────────────────────────────────────

export type WorkNotifyEvent =
  | { kind: "assigned"; orderId: number; teamId: number }
  | { kind: "unassigned"; orderId: number; teamId: number; newTeamName: string | null }
  | { kind: "rescheduled"; orderId: number; teamId: number; from: Date | null }
  | { kind: "cancelled"; orderId: number; teamId: number }
  | { kind: "completed"; orderId: number; byUserId: number | null; byTechnicianId?: number | null };

async function orgTimezone(orgId: number): Promise<string> {
  const [o] = await db.select({ tz: organizationsTable.timezone }).from(organizationsTable).where(eq(organizationsTable.id, orgId));
  return o?.tz || "Europe/Madrid";
}

function fmtWhen(d: Date | null, tz: string): string {
  if (!d) return "Sin fecha";
  const day = d.toLocaleDateString("es-ES", { weekday: "short", day: "numeric", month: "short", timeZone: tz });
  const time = d.toLocaleTimeString("es-ES", { hour: "2-digit", minute: "2-digit", timeZone: tz });
  return `${day} · ${time}`;
}

/**
 * Botón «Abrir la ficha» para los avisos de grupo. En grupos Telegram no permite
 * botones de Mini App, así que lleva al chat privado con el bot (/start F-<id>),
 * que responde con el botón que abre la ficha dentro de Telegram.
 */
async function fichaButton(orgId: number, orderId: number): Promise<TgReplyMarkup | undefined> {
  const bot = await getBotUsername(orgId);
  return bot ? { inline_keyboard: [[{ text: "📲 Abrir la ficha", url: `https://t.me/${bot}?start=F-${orderId}` }]] } : undefined;
}

/** Construye el texto del aviso. Exportado para los tests. */
export async function buildWorkNotifyMessage(orgId: number, ev: WorkNotifyEvent): Promise<{ chatId: string; html: string; summary: string; replyMarkup?: TgReplyMarkup } | null> {
  const [o] = await db.select().from(workOrdersTable).where(and(eq(workOrdersTable.id, ev.orderId), eq(workOrdersTable.orgId, orgId)));
  if (!o) return null;
  const tz = await orgTimezone(orgId);
  const link = `${publicAppUrl()}/trabajos/${o.id}`;
  const title = `<b>${escapeHtml(o.title)}</b>`;

  if (ev.kind === "completed") {
    const [s] = await db.select({ chatId: workNotifySettingsTable.adminChatId }).from(workNotifySettingsTable).where(eq(workNotifySettingsTable.orgId, orgId));
    if (!s?.chatId) return null;
    const [team] = o.assignedTeamId ? await db.select({ name: workTeamsTable.name }).from(workTeamsTable).where(eq(workTeamsTable.id, o.assignedTeamId)) : [];
    const [byUser] = ev.byUserId ? await db.select({ name: usersTable.name, email: usersTable.email }).from(usersTable).where(eq(usersTable.id, ev.byUserId)) : [];
    const [byTech] = ev.byTechnicianId ? await db.select({ name: workTechniciansTable.name }).from(workTechniciansTable).where(eq(workTechniciansTable.id, ev.byTechnicianId)) : [];
    const by = byUser ?? (byTech ? { name: byTech.name, email: byTech.name } : undefined);
    const lines = [
      `✅ <b>Trabajo completado</b>`,
      title,
      team ? `👷 ${escapeHtml(team.name)}${by ? ` · cerrado por ${escapeHtml(by.name ?? by.email)}` : ""}` : by ? `👷 Cerrado por ${escapeHtml(by.name ?? by.email)}` : null,
      o.address ? `📍 ${escapeHtml(o.address)}` : null,
      `🔗 <a href="${link}">Ver la ficha</a>`,
    ];
    return { chatId: s.chatId, html: lines.filter(Boolean).join("\n"), summary: `trabajos: completado #${o.id}` };
  }

  const [team] = await db.select({ name: workTeamsTable.name, chatId: workTeamsTable.telegramChatId }).from(workTeamsTable)
    .where(and(eq(workTeamsTable.id, ev.teamId), eq(workTeamsTable.orgId, orgId)));
  if (!team?.chatId) return null;

  if (ev.kind === "assigned") {
    const [client] = o.clientId ? await db.select({ name: clientsTable.name, phone: clientsTable.phone }).from(clientsTable).where(eq(clientsTable.id, o.clientId)) : [];
    const contact = client?.name ?? o.guestName;
    const phone = client?.phone ?? o.guestPhone;
    const [{ n }] = await db.select({ n: sql<number>`count(*)::int` }).from(workOrderChecklistItemsTable)
      .innerJoin(workOrderChecklistsTable, eq(workOrderChecklistItemsTable.checklistId, workOrderChecklistsTable.id))
      .where(eq(workOrderChecklistsTable.workOrderId, o.id)) as [{ n: number }];
    const maps = o.address ? `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(o.address)}` : null;
    const lines = [
      `🛠 <b>Nuevo trabajo para ${escapeHtml(team.name)}</b>`,
      title,
      `🕘 ${fmtWhen(o.scheduledAt, tz)}${o.durationMin ? ` (${o.durationMin} min)` : ""}`,
      o.address ? `📍 <a href="${maps}">${escapeHtml(o.address)}</a>` : null,
      contact ? `👤 ${escapeHtml(contact)}${phone ? ` · ${escapeHtml(phone)}` : ""}` : null,
      n > 0 ? `☑️ Checklist: ${n} tarea${n === 1 ? "" : "s"}` : null,
      o.notes ? `📝 ${escapeHtml(o.notes.slice(0, 300))}` : null,
      `🔗 <a href="${link}">Ver en OmniTech</a>`,
    ];
    return { chatId: team.chatId, html: lines.filter(Boolean).join("\n"), summary: `trabajos: asignado #${o.id} a ${team.name}`, replyMarkup: await fichaButton(orgId, o.id) };
  }

  if (ev.kind === "rescheduled") {
    const lines = [
      `📅 <b>Cambio de fecha</b>`,
      title,
      `Antes: <s>${fmtWhen(ev.from, tz)}</s>`,
      `Ahora: <b>${fmtWhen(o.scheduledAt, tz)}</b>`,
      `🔗 <a href="${link}">Ver en OmniTech</a>`,
    ];
    return { chatId: team.chatId, html: lines.join("\n"), summary: `trabajos: reprogramado #${o.id}`, replyMarkup: await fichaButton(orgId, o.id) };
  }

  if (ev.kind === "cancelled") {
    return {
      chatId: team.chatId,
      html: [`🚫 <b>Trabajo cancelado</b>`, title, `🕘 Era: ${fmtWhen(o.scheduledAt, tz)}`, "No hace falta ir."].join("\n"),
      summary: `trabajos: cancelado #${o.id}`,
    };
  }

  // unassigned
  return {
    chatId: team.chatId,
    html: [`↪️ <b>Trabajo retirado de ${escapeHtml(team.name)}</b>`, title, `🕘 ${fmtWhen(o.scheduledAt, tz)}`,
      ev.newTeamName ? `Ahora lo hace ${escapeHtml(ev.newTeamName)}.` : "Ya no está asignado a vuestro equipo."].join("\n"),
    summary: `trabajos: retirado #${o.id} de ${team.name}`,
  };
}

const pending = new Set<Promise<void>>();
/** Espera a que terminen los avisos en curso (tests y apagado ordenado). */
export async function flushWorkNotifications(): Promise<void> { await Promise.all([...pending]); }

/** Envía los avisos en segundo plano. Nunca lanza. */
export function notifyWork(orgId: number, events: WorkNotifyEvent[]): Promise<void> {
  if (events.length === 0) return Promise.resolve();
  const p = notifyWorkNow(orgId, events).finally(() => pending.delete(p));
  pending.add(p);
  return p;
}

async function notifyWorkNow(orgId: number, events: WorkNotifyEvent[]): Promise<void> {
  const run = async () => {
    for (const ev of events) {
      try {
        const msg = await buildWorkNotifyMessage(orgId, ev);
        if (msg) await sendTelegramHtml(orgId, msg.chatId, msg.html, msg.summary, msg.replyMarkup);
      } catch (err) {
        console.error("[Trabajos Telegram] Aviso fallido:", err);
      }
    }
  };
  return run().catch(() => {});
}
