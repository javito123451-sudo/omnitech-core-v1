/**
 * Omni Trabajos — API de la Mini App de Telegram para técnicos SIN cuenta.
 *
 *   POST /api/trabajos-tg/session   { org, initData } → { token, technician, orgName }
 *   /api/trabajos-tg/*              → el MISMO router de Trabajos (routes/trabajos.ts),
 *                                     con el técnico como identidad y rol "tecnico".
 *
 * Seguridad:
 *   - initData se valida con la firma de Telegram (HMAC-SHA256 con clave
 *     HMAC("WebAppData", token del bot de Trabajos del workspace) y caduca a las 24 h.
 *   - El token de sesión va firmado con el token del bot (secreto solo del servidor),
 *     dura 12 h y en cada petición se comprueba que el técnico sigue activo y con
 *     ese mismo Telegram (si lo desvinculas o desactivas, deja de funcionar al momento).
 *   - Los permisos son los del rol "tecnico": solo ve y toca las fichas de sus equipos.
 */
import { Router, type Request, type Response, type NextFunction } from "express";
import { createHmac, timingSafeEqual } from "node:crypto";
import {
  db, workTechniciansTable, organizationsTable, workOrderAttachmentsTable, workOrdersTable, workTeamTechniciansTable,
} from "@workspace/db";
import { and, eq, inArray } from "drizzle-orm";
import { getOrgTelegramToken } from "../services/trabajosTelegram";
import { requireModule } from "../middlewares/requireModule";
import { trabajosRouter } from "./trabajos";

const INIT_DATA_MAX_AGE_S = 24 * 60 * 60;
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;

const b64url = (b: Buffer | string) => Buffer.from(b).toString("base64url");
const safeEq = (a: string, b: string) => {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

/** Valida el initData de una Mini App. Devuelve el usuario de Telegram o null. Exportado para tests. */
export function verifyInitData(initData: string, botToken: string, nowS = Math.floor(Date.now() / 1000)): { id: string; username?: string; first_name?: string } | null {
  if (!initData || initData.length > 4096) return null;
  const params = new URLSearchParams(initData);
  const hash = params.get("hash");
  if (!hash) return null;
  params.delete("hash");
  const dataCheckString = [...params.entries()].map(([k, v]) => `${k}=${v}`).sort().join("\n");
  const secret = createHmac("sha256", "WebAppData").update(botToken).digest();
  const expected = createHmac("sha256", secret).update(dataCheckString).digest("hex");
  if (!safeEq(expected, hash)) return null;
  const authDate = Number(params.get("auth_date"));
  if (!Number.isFinite(authDate) || nowS - authDate > INIT_DATA_MAX_AGE_S) return null;
  try {
    const user = JSON.parse(params.get("user") ?? "null") as { id?: number; username?: string; first_name?: string } | null;
    return user?.id != null ? { id: String(user.id), username: user.username, first_name: user.first_name } : null;
  } catch { return null; }
}

interface SessionPayload { o: number; t: number; u: string; exp: number }

function signSession(p: SessionPayload, botToken: string): string {
  const body = b64url(JSON.stringify(p));
  return `${body}.${b64url(createHmac("sha256", botToken).update(body).digest())}`;
}

function readSessionUnverified(token: string): { body: string; sig: string; p: SessionPayload } | null {
  const [body, sig] = token.split(".");
  if (!body || !sig) return null;
  try {
    const p = JSON.parse(Buffer.from(body, "base64url").toString()) as SessionPayload;
    return Number.isInteger(p.o) && Number.isInteger(p.t) && typeof p.u === "string" && typeof p.exp === "number" ? { body, sig, p } : null;
  } catch { return null; }
}

export const trabajosTgRouter = Router();

trabajosTgRouter.post("/session", async (req, res) => {
  const orgId = Number(req.body?.org);
  const initData = typeof req.body?.initData === "string" ? req.body.initData : "";
  if (!Number.isInteger(orgId) || orgId <= 0) { res.status(400).json({ error: "invalid_org" }); return; }
  const token = await getOrgTelegramToken(orgId);
  const tgUser = token ? verifyInitData(initData, token) : null;
  if (!token || !tgUser) { res.status(401).json({ error: "invalid_telegram_data" }); return; }

  const [tech] = await db.select({ id: workTechniciansTable.id, name: workTechniciansTable.name }).from(workTechniciansTable)
    .where(and(eq(workTechniciansTable.orgId, orgId), eq(workTechniciansTable.telegramUserId, tgUser.id), eq(workTechniciansTable.active, true)));
  if (!tech) { res.status(403).json({ error: "not_a_technician" }); return; }

  const [org] = await db.select({ name: organizationsTable.name }).from(organizationsTable).where(eq(organizationsTable.id, orgId));
  const session = signSession({ o: orgId, t: tech.id, u: tgUser.id, exp: Date.now() + SESSION_TTL_MS }, token);
  res.json({ token: session, technician: tech, orgName: org?.name ?? null });
});

/** Autentica la sesión de la Mini App y deja al técnico como identidad de la petición. */
async function requireTgTechnician(req: Request, res: Response, next: NextFunction) {
  const raw = (req.headers.authorization ?? "").replace(/^Bearer\s+/i, "");
  const parsed = readSessionUnverified(raw);
  if (!parsed || parsed.p.exp < Date.now()) { res.status(401).json({ error: "session_expired" }); return; }
  const token = await getOrgTelegramToken(parsed.p.o);
  const expected = token ? b64url(createHmac("sha256", token).update(parsed.body).digest()) : "";
  if (!token || !safeEq(expected, parsed.sig)) { res.status(401).json({ error: "session_expired" }); return; }

  const [tech] = await db.select({ id: workTechniciansTable.id }).from(workTechniciansTable)
    .where(and(eq(workTechniciansTable.id, parsed.p.t), eq(workTechniciansTable.orgId, parsed.p.o),
      eq(workTechniciansTable.telegramUserId, parsed.p.u), eq(workTechniciansTable.active, true)));
  if (!tech) { res.status(401).json({ error: "session_expired" }); return; }

  req.orgId = parsed.p.o;
  req.orgRole = "tecnico";
  req.effectiveRole = "tecnico";
  req.trabajosTechnicianId = tech.id;
  req.userId = undefined;
  next();
}

// ── Descarga de adjuntos fuera de la Mini App ────────────────────────────────
// Telegram no puede abrir un PDF con cabecera Authorization, así que se firma un
// enlace de un solo adjunto que caduca a los 5 minutos (nunca el token de sesión).

const DOWNLOAD_TTL_MS = 5 * 60 * 1000;
const downloadSig = (botToken: string, o: number, t: number, a: number, e: number) =>
  b64url(createHmac("sha256", botToken).update(`dl.${o}.${t}.${a}.${e}`).digest());

async function attachmentVisibleToTechnician(orgId: number, technicianId: number, attachmentId: number) {
  const teams = (await db.select({ id: workTeamTechniciansTable.teamId }).from(workTeamTechniciansTable)
    .where(eq(workTeamTechniciansTable.technicianId, technicianId))).map((r) => r.id);
  if (!teams.length) return null;
  const [a] = await db.select({ title: workOrderAttachmentsTable.title, mime: workOrderAttachmentsTable.mime, fileData: workOrderAttachmentsTable.fileData })
    .from(workOrderAttachmentsTable)
    .innerJoin(workOrdersTable, eq(workOrderAttachmentsTable.workOrderId, workOrdersTable.id))
    .where(and(eq(workOrderAttachmentsTable.id, attachmentId), eq(workOrdersTable.orgId, orgId), inArray(workOrdersTable.assignedTeamId, teams)));
  return a?.fileData ? a : null;
}

trabajosTgRouter.post("/download-link/:id", requireTgTechnician, async (req, res) => {
  const id = Number(req.params["id"]);
  const orgId = req.orgId!, techId = req.trabajosTechnicianId!;
  if (!Number.isInteger(id) || !(await attachmentVisibleToTechnician(orgId, techId, id))) { res.status(404).json({ error: "not_found" }); return; }
  const token = (await getOrgTelegramToken(orgId))!;
  const e = Date.now() + DOWNLOAD_TTL_MS;
  const base = (process.env["PUBLIC_URL"] || "https://www.omnitech-core.com").replace(/\/$/, "");
  res.json({ url: `${base}/api/trabajos-tg/download/${id}?o=${orgId}&t=${techId}&e=${e}&s=${downloadSig(token, orgId, techId, id, e)}` });
});

trabajosTgRouter.get("/download/:id", async (req, res) => {
  const id = Number(req.params["id"]), o = Number(req.query["o"]), t = Number(req.query["t"]), e = Number(req.query["e"]);
  const s = String(req.query["s"] ?? "");
  if (![id, o, t, e].every(Number.isInteger) || e < Date.now()) { res.status(410).send("Enlace caducado. Vuelve a abrirlo desde la ficha."); return; }
  const token = await getOrgTelegramToken(o);
  if (!token || !safeEq(downloadSig(token, o, t, id, e), s)) { res.status(403).send("Enlace no válido."); return; }
  const [tech] = await db.select({ id: workTechniciansTable.id }).from(workTechniciansTable)
    .where(and(eq(workTechniciansTable.id, t), eq(workTechniciansTable.orgId, o), eq(workTechniciansTable.active, true)));
  const a = tech ? await attachmentVisibleToTechnician(o, t, id) : null;
  if (!a) { res.status(404).send("No encontrado."); return; }
  res.setHeader("Content-Type", a.mime ?? "application/octet-stream");
  res.setHeader("Content-Disposition", `inline; filename="${encodeURIComponent(a.title)}"`);
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Cache-Control", "private, no-store");
  res.end(Buffer.from(a.fileData!, "base64"));
});

trabajosTgRouter.use(requireTgTechnician, requireModule("omni_trabajos"), trabajosRouter);
