// Aviso a quien invitó cuando alguien acepta su invitación y entra en el workspace:
//   1. Notificación en la campana de OmniTech (en el workspace del invitante).
//   2. Mensaje de Telegram al chat de responsable de Omni Trabajos de ese workspace, si está vinculado.
// Nunca rompe la aceptación: cualquier fallo se registra y se ignora.
import { db, notificationsTable, orgMembersTable, workNotifySettingsTable } from "@workspace/db";
import { asc, eq } from "drizzle-orm";
import { escapeHtml, sendTelegramHtml } from "./trabajosTelegram";

const ROLE_LABEL: Record<string, string> = {
  owner: "propietario/a", admin: "administrador/a", manager: "responsable", member: "miembro",
  tecnico: "técnico", vendedor: "vendedor/a", read_only: "solo lectura", client: "cliente", cliente: "cliente", guest: "invitado/a",
};

export interface InvitationAcceptedInfo {
  invitedBy: number | null;
  role: string;
  workspaceName: string;
  user: { name: string | null; email: string | null };
}

export async function notifyInvitationAccepted(info: InvitationAcceptedInfo): Promise<{ bell: boolean; telegram: boolean }> {
  const result = { bell: false, telegram: false };
  if (!info.invitedBy) return result;
  try {
    // Workspace del invitante: donde verá la campana.
    const [home] = await db.select({ orgId: orgMembersTable.orgId }).from(orgMembersTable)
      .where(eq(orgMembersTable.userId, info.invitedBy)).orderBy(asc(orgMembersTable.id)).limit(1);
    if (!home) return result;

    const who = info.user.name?.trim() || info.user.email || "Un usuario";
    const role = ROLE_LABEL[info.role] ?? info.role;
    await db.insert(notificationsTable).values({
      orgId: home.orgId,
      targetUserId: info.invitedBy,
      title: `${who} ya está dentro de ${info.workspaceName}`,
      body: `Ha aceptado tu invitación y ha entrado como ${role}${info.user.email && info.user.name ? ` (${info.user.email})` : ""}.`,
      link: "/control-center/invitations",
      level: "success",
    });
    result.bell = true;

    const [s] = await db.select({ chatId: workNotifySettingsTable.adminChatId }).from(workNotifySettingsTable)
      .where(eq(workNotifySettingsTable.orgId, home.orgId));
    if (s?.chatId) {
      const html = [
        `🎉 <b>Invitación aceptada</b>`,
        `<b>${escapeHtml(who)}</b> ya está dentro de <b>${escapeHtml(info.workspaceName)}</b>`,
        `👤 Rol: ${escapeHtml(role)}`,
        info.user.email ? `✉️ ${escapeHtml(info.user.email)}` : null,
      ].filter(Boolean).join("\n");
      const r = await sendTelegramHtml(home.orgId, s.chatId, html, `Invitación aceptada: ${who} → ${info.workspaceName}`);
      result.telegram = r.ok;
    }
  } catch (err) {
    console.warn("[Invitations] aviso de invitación aceptada falló:", String(err));
  }
  return result;
}
