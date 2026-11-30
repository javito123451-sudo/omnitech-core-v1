// ═══════════════════════════════════════════════════════════════════════════
//  Notificaciones del panel (la campana)
//
//  Lee la tabla `notifications` (FIX-AC en startupMigrations), donde ya
//  escriben: nuevos candidatos (register_candidate), escalaciones a humano
//  (escalate_to_human) y la acción notification.create del Action Engine.
//  Hasta ahora ninguna pantalla las mostraba.
//
//  Siempre acotado al workspace activo (req.orgId) Y al usuario (req.userId):
//  nadie ve ni marca notificaciones de otro usuario u otro workspace.
// ═══════════════════════════════════════════════════════════════════════════

import { Router, type Request, type Response } from "express";
import { db } from "@workspace/db";
import { sql } from "drizzle-orm";

export const notificationsRouter = Router();

interface NotificationRow {
  id: number;
  title: string;
  body: string;
  link: string | null;
  level: string;
  is_read: boolean;
  created_at: Date | string;
}

function scope(req: Request, res: Response): { orgId: number; userId: number } | null {
  if (!req.orgId || !req.userId) {
    res.status(401).json({ error: "No autenticado" });
    return null;
  }
  return { orgId: req.orgId, userId: req.userId };
}

// GET /api/notifications?limit=30 → { unread, items }
notificationsRouter.get("/", async (req, res) => {
  const s = scope(req, res);
  if (!s) return;
  const limit = Math.min(Math.max(Number(req.query["limit"] ?? 30) || 30, 1), 100);
  try {
    const items = await db.execute(sql`
      SELECT id, title, body, link, level, is_read, created_at
      FROM notifications
      WHERE org_id = ${s.orgId} AND target_user_id = ${s.userId}
      ORDER BY created_at DESC, id DESC
      LIMIT ${limit}
    `);
    const unreadRes = await db.execute(sql`
      SELECT COUNT(*)::int AS n FROM notifications
      WHERE org_id = ${s.orgId} AND target_user_id = ${s.userId} AND is_read = false
    `);
    const rows = (items as unknown as { rows: NotificationRow[] }).rows;
    const unread = ((unreadRes as unknown as { rows: Array<{ n: number }> }).rows[0]?.n) ?? 0;
    res.json({
      unread,
      items: rows.map((r) => ({
        id: r.id, title: r.title, body: r.body, link: r.link, level: r.level,
        isRead: r.is_read, createdAt: new Date(r.created_at).toISOString(),
      })),
    });
  } catch (err) {
    console.error("[Notifications] Error listando:", err);
    res.status(500).json({ error: "No se pudieron cargar las notificaciones" });
  }
});

// POST /api/notifications/:id/read
notificationsRouter.post("/:id/read", async (req, res) => {
  const s = scope(req, res);
  if (!s) return;
  const id = Number(req.params["id"]);
  if (!Number.isInteger(id) || id <= 0) { res.status(400).json({ error: "id inválido" }); return; }
  const r = await db.execute(sql`
    UPDATE notifications SET is_read = true
    WHERE id = ${id} AND org_id = ${s.orgId} AND target_user_id = ${s.userId}
    RETURNING id
  `);
  if ((r as unknown as { rows: unknown[] }).rows.length === 0) { res.status(404).json({ error: "No encontrada" }); return; }
  res.json({ ok: true });
});

// POST /api/notifications/read-all
notificationsRouter.post("/read-all", async (req, res) => {
  const s = scope(req, res);
  if (!s) return;
  await db.execute(sql`
    UPDATE notifications SET is_read = true
    WHERE org_id = ${s.orgId} AND target_user_id = ${s.userId} AND is_read = false
  `);
  res.json({ ok: true });
});
