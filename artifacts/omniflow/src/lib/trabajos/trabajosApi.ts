// Omni Trabajos — cliente del API y hooks (TanStack Query).
// El backend es la autoridad: permisos (trabajos.read/execute/write) y
// visibilidad por equipo para técnicos. La UI solo refleja lo que devuelve /meta.

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { authFetch } from "@/lib/authFetch";
import { useOrg } from "@/lib/orgContext";

const BASE = import.meta.env.BASE_URL.replace(/\/$/, "");

/**
 * Por dónde habla con el servidor. Por defecto, la app normal (/api/trabajos con la
 * sesión de OmniTech). La Mini App de Telegram lo cambia a /api/trabajos-tg con su
 * propia sesión firmada; el resto de la pantalla es exactamente la misma.
 */
export interface TrabajosTransport {
  apiPath: string;
  fetcher: (url: string, init?: RequestInit) => Promise<Response>;
  /** Workspace fijo (Mini App). Si es null se usa el de la sesión de OmniTech. */
  scope: number | null;
  /** Cómo abrir un adjunto de archivo en este entorno. */
  openAttachment?: (id: number) => Promise<void>;
}
let transport: TrabajosTransport = { apiPath: "/api/trabajos", fetcher: authFetch, scope: null };
export function configureTrabajosTransport(t: TrabajosTransport) { transport = t; }
export const isTelegramTransport = () => transport.apiPath !== "/api/trabajos";

export const WORK_STATUSES = ["pendiente", "programado", "en_curso", "bloqueado", "completado", "cancelado"] as const;
export const STATUS_LABEL: Record<string, string> = {
  pendiente: "Pendiente", programado: "Programado", en_curso: "En curso",
  bloqueado: "Bloqueado", completado: "Completado", cancelado: "Cancelado",
};
export const STATUS_STYLE: Record<string, string> = {
  pendiente:  "bg-slate-500/20 text-slate-300 border-slate-500/30",
  programado: "bg-blue-500/20 text-blue-300 border-blue-500/30",
  en_curso:   "bg-amber-500/20 text-amber-300 border-amber-500/30",
  bloqueado:  "bg-red-500/20 text-red-300 border-red-500/30",
  completado: "bg-emerald-500/20 text-emerald-300 border-emerald-500/30",
  cancelado:  "bg-slate-700/40 text-slate-500 border-slate-600/30",
};
/** Estados que puede fijar un técnico (sin trabajos.write). */
export const FIELD_STATUSES = ["en_curso", "bloqueado", "completado"] as const;

export interface WorkTeamLite { id: number; name: string; color: string }
export interface WorkTemplate { key: string; label: string; items: string[] }
export interface TrabajosMeta {
  statuses: string[]; templates: WorkTemplate[]; teams: WorkTeamLite[];
  canManage: boolean; canExecute: boolean; userId: number | null; technicianId?: number | null;
}
export interface WorkOrderRow {
  id: number; title: string; status: string; scheduledAt: string | null; durationMin: number | null;
  address: string | null; clientId: number | null; clientName: string | null; guestName: string | null;
  assignedTeamId: number | null; teamName: string | null; teamColor: string | null; updatedAt: string;
  itemsTotal: number; itemsDone: number; attachmentsCount: number;
}
export interface ChecklistItem { id: number; checklistId: number; text: string; done: boolean; doneBy: number | null; doneAt: string | null; position: number }
export interface Checklist { id: number; workOrderId: number; title: string; position: number; items: ChecklistItem[] }
export interface Attachment {
  id: number; kind: "link" | "file"; title: string; url: string | null; mime: string | null;
  sizeBytes: number | null; uploadedBy: number | null; createdAt: string;
  /** Lo subió quien está viendo la ficha (puede borrarlo aunque no sea admin). */
  mine?: boolean;
}
export interface Activity {
  id: number; action: string; payload: Record<string, unknown>; createdAt: string;
  actorName: string | null; actorEmail: string | null;
}
export interface WorkOrderDetail {
  id: number; orgId: number; title: string; status: string; scheduledAt: string | null; durationMin: number | null;
  address: string | null; clientId: number | null; guestName: string | null; guestPhone: string | null;
  assignedTeamId: number | null; notes: string | null; completedAt: string | null; createdAt: string; updatedAt: string;
  client: { id: number; name: string; phone: string | null; email: string | null } | null;
  team: WorkTeamLite | null;
  checklists: Checklist[]; attachments: Attachment[]; activity: Activity[];
}
export interface TelegramLinkState { linked: boolean; chatTitle: string | null; linkedAt: string | null; pendingCode: string | null }
export interface WorkTeam {
  id: number; name: string; color: string;
  members: { userId: number; name: string | null; email: string }[];
  technicians: { id: number; name: string; linked: boolean }[];
  telegram: TelegramLinkState;
}
export interface WorkTechnician {
  id: number; name: string; phone: string | null; active: boolean; createdAt: string;
  telegram: { linked: boolean; username: string | null; linkedAt: string | null; pendingCode: string | null };
  teams: WorkTeamLite[];
}
export interface TechnicianLink { code: string; expiresAt: string; botUsername: string | null; url: string | null; whatsappUrl: string; message: string }
export interface TelegramStatus { botConfigured: boolean; botSource: "trabajos" | "ava" | null; botUsername: string | null; admin: TelegramLinkState }
export interface TelegramLink { code: string; expiresAt: string; botUsername: string | null; command: string; url: string | null }
export interface OrgMemberLite { userId: number; name: string | null; email: string; role: string }
export interface ClientLite { id: number; name: string; phone: string | null; email: string | null }

const ERROR_MESSAGES: Record<string, string> = {
  title_required: "Pon un título a la ficha.",
  invalid_status: "Estado no válido.",
  invalid_date: "Fecha no válida.",
  client_not_found: "El cliente no existe en tu workspace.",
  team_not_found: "El equipo no existe en tu workspace.",
  invalid_template: "Plantilla no válida.",
  checklist_incomplete: "Quedan tareas del checklist sin marcar.",
  invalid_url: "El enlace debe empezar por http:// o https://.",
  file_required: "Elige un archivo.",
  file_too_large: "El archivo supera los 10 MB.",
  invalid_file_type: "Solo se aceptan PDF e imágenes (JPG, PNG, WEBP, HEIC).",
  text_required: "Escribe algo antes de enviar.",
  name_required: "Pon un nombre al equipo.",
  invalid_members: "Algún miembro no pertenece a este workspace.",
  not_found: "No se encontró (puede haberse eliminado o no estar asignado a tu equipo).",
  permission_denied: "No tienes permiso para esta acción.",
  telegram_not_configured: "Primero conecta el bot de Telegram en Integraciones → Telegram.",
  telegram_not_linked: "Este chat todavía no está vinculado.",
  telegram_send_failed: "Telegram no aceptó el mensaje. Comprueba que el bot sigue en el grupo.",
  not_a_technician: "Tu Telegram no está dado de alta como técnico. Pide a tu responsable el enlace de alta.",
  invalid_telegram_data: "Abre esta pantalla desde el bot de Telegram.",
  session_expired: "La sesión ha caducado. Cierra y vuelve a abrir «Mis trabajos».",
  invalid_token: "Ese token no es válido. Cópialo entero de @BotFather (números, dos puntos y letras).",
  same_as_ava_bot: "Ese token es el del bot de AVA. Usa otro bot distinto para Trabajos.",
  bot_in_use_other_workspace: "Ese bot ya lo usa otro workspace. Crea un bot nuevo en @BotFather para este (si no, el otro se quedaría sin avisos).",
  webhook_failed: "Telegram no aceptó la configuración del bot. Prueba otra vez en un minuto.",
  module_disabled: "El módulo Omni Trabajos no está activado en tu workspace.",
};

export class TrabajosApiError extends Error {
  constructor(readonly status: number, readonly code: string | null, message: string, readonly body: Record<string, unknown> = {}) {
    super(message); this.name = "TrabajosApiError";
  }
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const isForm = init.body instanceof FormData;
  const res = await transport.fetcher(`${BASE}${transport.apiPath}${path}`, {
    ...init,
    headers: { ...(init.body && !isForm ? { "Content-Type": "application/json" } : {}), ...(init.headers ?? {}) },
  });
  if (!res.ok) {
    let body: Record<string, unknown> = {};
    try { body = await res.json() as Record<string, unknown>; } catch { /* sin cuerpo */ }
    const code = typeof body["error"] === "string" ? body["error"] : null;
    const message = (code && ERROR_MESSAGES[code]) ?? (res.status === 403 ? ERROR_MESSAGES["permission_denied"]! : `No se pudo completar la operación (${res.status}).`);
    throw new TrabajosApiError(res.status, code, message, body);
  }
  return res.json() as Promise<T>;
}

/** Abre un adjunto de archivo (la descarga necesita el token, así que va por blob). */
export async function openAttachmentFile(id: number): Promise<void> {
  if (transport.openAttachment) return transport.openAttachment(id);
  const win = window.open("", "_blank");
  const res = await transport.fetcher(`${BASE}${transport.apiPath}/attachments/${id}/file`);
  if (!res.ok) { win?.close(); throw new Error(ERROR_MESSAGES["not_found"]); }
  const url = URL.createObjectURL(await res.blob());
  if (win) win.location.href = url; else window.location.href = url;
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

const useOrgId = () => {
  const sessionOrg = useOrg().org?.id ?? null;
  return transport.scope ?? sessionOrg;
};
const KEY = "trabajos";

export function useTrabajosMeta() {
  const orgId = useOrgId();
  return useQuery({ queryKey: [KEY, orgId, "meta"], queryFn: () => request<TrabajosMeta>("/meta"), enabled: orgId !== null });
}

export interface OrderFilters { status?: string; teamId?: number; mine?: boolean; q?: string; from?: string; to?: string }
export function useWorkOrders(f: OrderFilters) {
  const orgId = useOrgId();
  const qs = new URLSearchParams();
  if (f.status) qs.set("status", f.status);
  if (f.teamId) qs.set("teamId", String(f.teamId));
  if (f.mine) qs.set("mine", "1");
  if (f.q?.trim()) qs.set("q", f.q.trim());
  if (f.from) qs.set("from", f.from);
  if (f.to) qs.set("to", f.to);
  const suffix = qs.toString() ? `?${qs}` : "";
  return useQuery({
    queryKey: [KEY, orgId, "orders", suffix],
    queryFn: () => request<WorkOrderRow[]>(`/orders${suffix}`),
    enabled: orgId !== null,
    refetchInterval: 60_000,
  });
}

export function useWorkOrder(id: number | null) {
  const orgId = useOrgId();
  return useQuery({
    queryKey: [KEY, orgId, "order", id],
    queryFn: () => request<WorkOrderDetail>(`/orders/${id}`),
    enabled: orgId !== null && id !== null,
    refetchInterval: 30_000,
  });
}

export function useWorkTeams(enabled: boolean) {
  const orgId = useOrgId();
  return useQuery({ queryKey: [KEY, orgId, "teams"], queryFn: () => request<WorkTeam[]>("/teams"), enabled: enabled && orgId !== null });
}
export function useOrgMembers(enabled: boolean) {
  const orgId = useOrgId();
  return useQuery({ queryKey: [KEY, orgId, "members"], queryFn: () => request<OrgMemberLite[]>("/members"), enabled: enabled && orgId !== null });
}
export function useWorkClients(q: string, enabled: boolean) {
  const orgId = useOrgId();
  return useQuery({ queryKey: [KEY, orgId, "clients", q.trim()], queryFn: () => request<ClientLite[]>(`/clients?q=${encodeURIComponent(q.trim())}`), enabled: enabled && orgId !== null });
}

function useTrabajosMutation<TIn, TOut>(fn: (input: TIn) => Promise<TOut>) {
  const qc = useQueryClient();
  const orgId = useOrgId();
  return useMutation({ mutationFn: fn, onSuccess: () => { void qc.invalidateQueries({ queryKey: [KEY, orgId] }); } });
}

export interface NewOrderInput {
  title: string; scheduledAt?: string | null; durationMin?: number | null; address?: string;
  clientId?: number | null; guestName?: string; guestPhone?: string; assignedTeamId?: number | null;
  notes?: string; template?: string; checklistItems?: string[];
}
export type OrderPatch = Partial<Omit<NewOrderInput, "template" | "checklistItems">> & { status?: string; force?: boolean };

const json = (b: unknown) => JSON.stringify(b);

export const useCreateOrder = () => useTrabajosMutation((b: NewOrderInput) => request<{ id: number }>("/orders", { method: "POST", body: json(b) }));
export const useUpdateOrder = () => useTrabajosMutation((a: { id: number; patch: OrderPatch }) => request<unknown>(`/orders/${a.id}`, { method: "PATCH", body: json(a.patch) }));
export const useDeleteOrder = () => useTrabajosMutation((id: number) => request<unknown>(`/orders/${id}`, { method: "DELETE" }));

export const useAddChecklist = () => useTrabajosMutation((a: { orderId: number; title?: string; template?: string; items?: string[] }) =>
  request<unknown>(`/orders/${a.orderId}/checklists`, { method: "POST", body: json({ title: a.title, template: a.template, items: a.items }) }));
export const useDeleteChecklist = () => useTrabajosMutation((id: number) => request<unknown>(`/checklists/${id}`, { method: "DELETE" }));
export const useAddItem = () => useTrabajosMutation((a: { checklistId: number; text: string }) =>
  request<unknown>(`/checklists/${a.checklistId}/items`, { method: "POST", body: json({ text: a.text }) }));
export const useUpdateItem = () => useTrabajosMutation((a: { id: number; done?: boolean; text?: string }) =>
  request<unknown>(`/items/${a.id}`, { method: "PATCH", body: json({ done: a.done, text: a.text }) }));
export const useDeleteItem = () => useTrabajosMutation((id: number) => request<unknown>(`/items/${id}`, { method: "DELETE" }));

export const useAddLink = () => useTrabajosMutation((a: { orderId: number; title?: string; url: string }) =>
  request<unknown>(`/orders/${a.orderId}/attachments/link`, { method: "POST", body: json({ title: a.title, url: a.url }) }));
export const useUploadFile = () => useTrabajosMutation((a: { orderId: number; file: File; title?: string }) => {
  const fd = new FormData();
  fd.append("file", a.file);
  if (a.title) fd.append("title", a.title);
  return request<unknown>(`/orders/${a.orderId}/attachments/file`, { method: "POST", body: fd });
});
export const useDeleteAttachment = () => useTrabajosMutation((id: number) => request<unknown>(`/attachments/${id}`, { method: "DELETE" }));
export const useAddComment = () => useTrabajosMutation((a: { orderId: number; text: string }) =>
  request<unknown>(`/orders/${a.orderId}/comments`, { method: "POST", body: json({ text: a.text }) }));

export const useCreateTeam = () => useTrabajosMutation((b: { name: string; color?: string; memberIds: number[]; technicianIds?: number[] }) => request<unknown>("/teams", { method: "POST", body: json(b) }));
export const useUpdateTeam = () => useTrabajosMutation((a: { id: number; name?: string; color?: string; memberIds?: number[]; technicianIds?: number[] }) =>
  request<unknown>(`/teams/${a.id}`, { method: "PATCH", body: json({ name: a.name, color: a.color, memberIds: a.memberIds, technicianIds: a.technicianIds }) }));

// ── Técnicos sin cuenta (Telegram) ───────────────────────────────────────────

export function useTechnicians(enabled: boolean, polling = false) {
  const orgId = useOrgId();
  return useQuery({
    queryKey: [KEY, orgId, "technicians"],
    queryFn: () => request<WorkTechnician[]>("/technicians"),
    enabled: enabled && orgId !== null,
    refetchInterval: polling ? 3000 : false,
  });
}
export const useCreateTechnician = () => useTrabajosMutation((b: { name: string; phone?: string; teamIds: number[] }) =>
  request<{ id: number; name: string; phone: string | null; link: TechnicianLink }>("/technicians", { method: "POST", body: json(b) }));
export const useUpdateTechnician = () => useTrabajosMutation((a: { id: number; name?: string; phone?: string; teamIds?: number[]; active?: boolean }) =>
  request<unknown>(`/technicians/${a.id}`, { method: "PATCH", body: json({ name: a.name, phone: a.phone, teamIds: a.teamIds, active: a.active }) }));
export const useTechnicianLink = () => useTrabajosMutation((id: number) => request<TechnicianLink>(`/technicians/${id}/link`, { method: "POST" }));
export const useUnlinkTechnician = () => useTrabajosMutation((id: number) => request<unknown>(`/technicians/${id}/telegram`, { method: "DELETE" }));
export const useDeleteTechnician = () => useTrabajosMutation((id: number) => request<unknown>(`/technicians/${id}`, { method: "DELETE" }));
export const useDeleteTeam = () => useTrabajosMutation((id: number) => request<unknown>(`/teams/${id}`, { method: "DELETE" }));

// ── Telegram ─────────────────────────────────────────────────────────────────

/** Estado del bot y del chat de avisos del responsable. Se refresca rápido mientras se vincula. */
export function useTelegramStatus(enabled: boolean, polling = false) {
  const orgId = useOrgId();
  return useQuery({
    queryKey: [KEY, orgId, "telegram-status"],
    queryFn: () => request<TelegramStatus>("/telegram/status"),
    enabled: enabled && orgId !== null,
    refetchInterval: polling ? 3000 : false,
  });
}
export function useWorkTeamsPolling(polling: boolean) {
  const orgId = useOrgId();
  return useQuery({ queryKey: [KEY, orgId, "teams"], queryFn: () => request<WorkTeam[]>("/teams"), enabled: orgId !== null, refetchInterval: polling ? 3000 : false });
}
export const useLinkTeamTelegram = () => useTrabajosMutation((teamId: number) => request<TelegramLink>(`/teams/${teamId}/telegram/link`, { method: "POST" }));
export const useUnlinkTeamTelegram = () => useTrabajosMutation((teamId: number) => request<unknown>(`/teams/${teamId}/telegram`, { method: "DELETE" }));
export const useTestTeamTelegram = () => useTrabajosMutation((teamId: number) => request<unknown>(`/teams/${teamId}/telegram/test`, { method: "POST" }));
export const useSetTrabajosBot = () => useTrabajosMutation((token: string) =>
  request<{ ok: true; username: string | null; unlinkedChats: number }>("/telegram/bot", { method: "PUT", body: json({ token }) }));
export const useRemoveTrabajosBot = () => useTrabajosMutation((_: void) => request<{ ok: true; unlinkedChats: number }>("/telegram/bot", { method: "DELETE" }));
export const useLinkAdminTelegram = () => useTrabajosMutation((_: void) => request<TelegramLink>("/telegram/admin/link", { method: "POST" }));
export const useUnlinkAdminTelegram = () => useTrabajosMutation((_: void) => request<unknown>("/telegram/admin", { method: "DELETE" }));
export const useTestAdminTelegram = () => useTrabajosMutation((_: void) => request<unknown>("/telegram/admin/test", { method: "POST" }));

// ── Utilidades de formato ────────────────────────────────────────────────────

export function timeAgo(iso: string): string {
  const s = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 1000));
  if (s < 60) return "hace un momento";
  const m = Math.round(s / 60);
  if (m < 60) return `hace ${m} minuto${m === 1 ? "" : "s"}`;
  const h = Math.round(m / 60);
  if (h < 24) return `hace ${h} hora${h === 1 ? "" : "s"}`;
  const d = Math.round(h / 24);
  return `hace ${d} día${d === 1 ? "" : "s"}`;
}

export function fmtSize(bytes: number | null): string {
  if (!bytes) return "";
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1).replace(".", ",")} MB`;
}

export function fmtWhen(iso: string | null): string {
  if (!iso) return "Sin fecha";
  const d = new Date(iso);
  return d.toLocaleString("es-ES", { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
}

export function fmtTime(iso: string | null): string {
  if (!iso) return "--:--";
  return new Date(iso).toLocaleTimeString("es-ES", { hour: "2-digit", minute: "2-digit" });
}

/** Texto de una entrada de actividad, estilo "ha añadido Checklist a esta ficha". */
export function activityText(a: Activity): string {
  const p = a.payload ?? {};
  const s = (k: string) => (typeof p[k] === "string" ? (p[k] as string) : "");
  switch (a.action) {
    case "created": return "ha creado esta ficha";
    case "updated": return "ha editado la ficha";
    case "status_changed": return `ha cambiado el estado a ${STATUS_LABEL[s("to")] ?? s("to")}`;
    case "assigned": return p["teamName"] ? `ha asignado la ficha a ${s("teamName")}` : "ha quitado el equipo asignado";
    case "rescheduled": return p["to"] ? `ha reprogramado para ${fmtWhen(s("to"))}` : "ha quitado la fecha";
    case "checklist_added": return `ha añadido ${s("title") || "Checklist"} a esta ficha`;
    case "checklist_removed": return `ha eliminado ${s("title") || "un checklist"}`;
    case "item_added": return `ha añadido la tarea «${s("text")}»`;
    case "item_removed": return `ha eliminado la tarea «${s("text")}»`;
    case "item_checked": return `ha completado «${s("text")}»`;
    case "item_unchecked": return `ha desmarcado «${s("text")}»`;
    case "attachment_added": return `ha adjuntado ${s("title")} a esta ficha`;
    case "attachment_removed": return `ha eliminado el adjunto ${s("title")}`;
    case "comment": return "";
    default: return a.action;
  }
}

export function mapsUrl(address: string): string {
  return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(address)}`;
}
