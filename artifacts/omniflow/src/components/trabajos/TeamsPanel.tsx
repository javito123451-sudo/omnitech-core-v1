// Omni Trabajos — gestión de equipos (quién ve qué fichas) y avisos por Telegram.
import { useEffect, useState } from "react";
import { Link } from "wouter";
import { Plus, Pencil, Trash2, Users, Send, Link2, Unlink, BellRing, Copy, Check, Loader2, ExternalLink, Bot, KeyRound } from "lucide-react";
import { useToast } from "@/hooks/use-toast";
import { Modal, Field, ErrorBanner, EmptyState, inputCls, primaryBtn, ghostBtn } from "@/components/fleet/fleetUi";
import { TechniciansSection } from "@/components/trabajos/TechniciansPanel";
import {
  useWorkTeamsPolling, useOrgMembers, useTechnicians, useCreateTeam, useUpdateTeam, useDeleteTeam,
  useTelegramStatus, useLinkTeamTelegram, useUnlinkTeamTelegram, useTestTeamTelegram,
  useLinkAdminTelegram, useUnlinkAdminTelegram, useTestAdminTelegram, useSetTrabajosBot, useRemoveTrabajosBot,
  type WorkTeam, type TelegramLink,
} from "@/lib/trabajos/trabajosApi";

const COLORS = ["#3b82f6", "#10b981", "#f59e0b", "#ef4444", "#8b5cf6", "#ec4899", "#14b8a6", "#64748b"];
const ROLE_LABEL: Record<string, string> = { tecnico: "Técnico", owner: "Owner", admin: "Admin", manager: "Manager", member: "Miembro" };
const smallBtn = "inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-medium transition-colors";

function useErrToast() {
  const { toast } = useToast();
  return (e: unknown) => toast({ title: (e as Error).message, variant: "destructive" });
}

// ── Alta / edición de equipo ────────────────────────────────────────────────

function TeamForm({ team, onClose }: { team: WorkTeam | null; onClose: () => void }) {
  const { toast } = useToast();
  const members = useOrgMembers(true);
  const techs = useTechnicians(true);
  const create = useCreateTeam();
  const update = useUpdateTeam();
  const [name, setName] = useState(team?.name ?? "");
  const [color, setColor] = useState(team?.color ?? COLORS[0]!);
  const [selected, setSelected] = useState<Set<number>>(new Set(team?.members.map((m) => m.userId) ?? []));
  const [selectedTechs, setSelectedTechs] = useState<Set<number>>(new Set((team?.technicians ?? []).map((t) => t.id) ?? []));
  const toggleTech = (id: number) => setSelectedTechs((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const [err, setErr] = useState<string | null>(null);

  const toggle = (id: number) => setSelected((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const submit = async () => {
    setErr(null);
    try {
      if (team) await update.mutateAsync({ id: team.id, name: name.trim(), color, memberIds: [...selected], technicianIds: [...selectedTechs] });
      else await create.mutateAsync({ name: name.trim(), color, memberIds: [...selected], technicianIds: [...selectedTechs] });
      toast({ title: team ? "Equipo actualizado" : "Equipo creado" });
      onClose();
    } catch (e) { setErr((e as Error).message); }
  };

  return (
    <Modal title={team ? "Editar equipo" : "Nuevo equipo"} onClose={onClose}>
      <ErrorBanner message={err} />
      <Field label="Nombre" htmlFor="team-name">
        <input id="team-name" className={inputCls} value={name} onChange={(e) => setName(e.target.value)} placeholder="EQUIPO JAVY" />
      </Field>
      <div className="flex gap-2">
        {COLORS.map((c) => (
          <button key={c} type="button" onClick={() => setColor(c)} aria-label={`Color ${c}`}
            className={`w-7 h-7 rounded-full ${color === c ? "ring-2 ring-white ring-offset-2 ring-offset-slate-800" : ""}`} style={{ background: c }} />
        ))}
      </div>
      <div>
        <p className="text-xs text-slate-400 mb-2">Miembros (verán las fichas asignadas a este equipo)</p>
        <div className="max-h-56 overflow-y-auto space-y-1">
          {members.data?.map((m) => (
            <label key={m.userId} className="flex items-center gap-3 px-2 py-1.5 rounded-lg hover:bg-slate-700/50 cursor-pointer">
              <input type="checkbox" checked={selected.has(m.userId)} onChange={() => toggle(m.userId)} className="w-4 h-4 accent-blue-500" />
              <span className="text-sm text-slate-200 flex-1">{m.name ?? m.email}</span>
              <span className="text-xs text-slate-500">{ROLE_LABEL[m.role] ?? m.role}</span>
            </label>
          ))}
          {members.data?.length === 0 && <p className="text-sm text-slate-500">No hay miembros.</p>}
        </div>
      </div>
      {!!techs.data?.length && (
        <div>
          <p className="text-xs text-slate-400 mb-2">Técnicos por Telegram</p>
          <div className="max-h-56 overflow-y-auto space-y-1">
            {techs.data.map((t) => (
              <label key={t.id} className="flex items-center gap-3 px-2 py-1.5 rounded-lg hover:bg-slate-700/50 cursor-pointer">
                <input type="checkbox" checked={selectedTechs.has(t.id)} onChange={() => toggleTech(t.id)} className="w-4 h-4 accent-blue-500" />
                <span className="text-sm text-slate-200 flex-1">{t.name}</span>
                <span className="text-xs text-slate-500">{t.telegram.linked ? "Telegram" : "pendiente"}</span>
              </label>
            ))}
          </div>
        </div>
      )}
      <div className="flex justify-end gap-2">
        <button type="button" onClick={onClose} className={ghostBtn}>Cancelar</button>
        <button type="button" onClick={() => void submit()} disabled={!name.trim() || create.isPending || update.isPending} className={primaryBtn}>Guardar</button>
      </div>
    </Modal>
  );
}

// ── Modal de vinculación con Telegram ───────────────────────────────────────

function LinkTelegramModal({ kind, teamName, link, linked, onClose }: {
  kind: "group" | "private"; teamName?: string; link: TelegramLink; linked: boolean; onClose: () => void;
}) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try { await navigator.clipboard.writeText(link.command); setCopied(true); setTimeout(() => setCopied(false), 1500); } catch { /* sin portapapeles */ }
  };
  const expires = new Date(link.expiresAt).toLocaleString("es-ES", { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });

  return (
    <Modal title={kind === "group" ? `Avisos de ${teamName} en Telegram` : "Tus avisos en Telegram"} onClose={onClose}>
      {linked ? (
        <div className="text-center py-6 space-y-3">
          <div className="w-14 h-14 rounded-full bg-emerald-500/20 text-emerald-400 flex items-center justify-center mx-auto"><Check className="w-7 h-7" /></div>
          <p className="text-lg font-semibold text-white">¡Vinculado!</p>
          <p className="text-sm text-slate-400">{kind === "group" ? "El bot ha enviado un mensaje de confirmación al grupo." : "El bot te ha enviado un mensaje de confirmación."}</p>
          <button onClick={onClose} className={primaryBtn}>Hecho</button>
        </div>
      ) : (
        <div className="space-y-4">
          {link.url ? (
            <a href={link.url} target="_blank" rel="noopener noreferrer"
              className="flex items-center justify-center gap-2 w-full py-3 rounded-xl bg-[#229ED9] hover:bg-[#1d8dc2] text-white font-semibold">
              <Send className="w-4 h-4" /> {kind === "group" ? "Abrir Telegram y elegir el grupo" : "Abrir el chat con el bot"}
              <ExternalLink className="w-3.5 h-3.5 opacity-70" />
            </a>
          ) : (
            <p className="text-sm text-amber-300">No he podido leer el nombre del bot. Usa el código de abajo.</p>
          )}
          <ol className="text-sm text-slate-300 space-y-1.5 list-decimal pl-5">
            {kind === "group" ? (
              <>
                <li>Pulsa el botón y elige el grupo del equipo (o crea uno nuevo con los técnicos).</li>
                <li>Telegram añadirá el bot <b>@{link.botUsername ?? "tu bot"}</b> al grupo y lo vinculará solo.</li>
              </>
            ) : (
              <>
                <li>Pulsa el botón y, en Telegram, toca <b>Iniciar</b>.</li>
                <li>Ahí te llegará el aviso cada vez que un equipo complete un trabajo.</li>
              </>
            )}
          </ol>
          <div className="bg-slate-900/60 border border-slate-700/60 rounded-xl p-3">
            <p className="text-xs text-slate-400 mb-2">¿No funciona el botón? Añade el bot a mano y escribe:</p>
            <div className="flex items-center gap-2">
              <code className="flex-1 text-base font-mono text-amber-300 bg-black/30 rounded-lg px-3 py-2">{link.command}</code>
              <button onClick={() => void copy()} className={`${smallBtn} bg-slate-700 text-slate-200 hover:bg-slate-600`} aria-label="Copiar comando">
                {copied ? <Check className="w-4 h-4" /> : <Copy className="w-4 h-4" />}
              </button>
            </div>
            <p className="text-[11px] text-slate-500 mt-2">El código caduca el {expires} y solo sirve una vez.</p>
          </div>
          <p className="flex items-center gap-2 text-xs text-slate-400"><Loader2 className="w-3.5 h-3.5 animate-spin" /> Esperando a que se vincule…</p>
        </div>
      )}
    </Modal>
  );
}

// ── Bot propio de Trabajos ──────────────────────────────────────────────────

function BotSetupModal({ hasLinks, onClose }: { hasLinks: boolean; onClose: () => void }) {
  const { toast } = useToast();
  const setBot = useSetTrabajosBot();
  const [token, setToken] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const submit = async () => {
    setErr(null);
    try {
      const r = await setBot.mutateAsync(token.trim());
      toast({ title: `Bot @${r.username ?? "de Trabajos"} listo`, description: r.unlinkedChats ? `${r.unlinkedChats} chat(s) desvinculado(s): vuelve a vincularlos con el bot nuevo.` : undefined });
      onClose();
    } catch (e) { setErr((e as Error).message); }
  };
  return (
    <Modal title="Bot propio para Omni Trabajos" onClose={onClose}>
      <ErrorBanner message={err} />
      <p className="text-sm text-slate-300">Así los avisos de trabajos salen por su propio bot y no se mezclan con AVA.</p>
      <ol className="text-sm text-slate-300 space-y-1.5 list-decimal pl-5">
        <li>En Telegram abre <b>@BotFather</b>.</li>
        <li>Si ya tienes el bot (p. ej. «Avisos Montaje»): <code className="text-amber-300">/mybots</code> → elígelo → <b>API Token</b>. Si no: <code className="text-amber-300">/newbot</code> y sigue los pasos.</li>
        <li>Copia el token y pégalo aquí.</li>
      </ol>
      <Field label="Token del bot" htmlFor="tg-bot-token">
        <input id="tg-bot-token" className={`${inputCls} font-mono`} value={token} onChange={(e) => setToken(e.target.value)}
          placeholder="123456789:AAH…" autoComplete="off" spellCheck={false} />
      </Field>
      {hasLinks && <p className="text-xs text-amber-300">Los grupos y chats ya vinculados se desvincularán: habrá que volver a vincularlos con el bot nuevo.</p>}
      <div className="flex justify-end gap-2">
        <button type="button" onClick={onClose} className={ghostBtn}>Cancelar</button>
        <button type="button" onClick={() => void submit()} disabled={!token.trim() || setBot.isPending} className={`${primaryBtn} flex items-center gap-1.5`}>
          {setBot.isPending ? <Loader2 className="w-4 h-4 animate-spin" /> : <KeyRound className="w-4 h-4" />} Guardar bot
        </button>
      </div>
    </Modal>
  );
}

// ── Fila de estado de Telegram (equipo o responsable) ───────────────────────

function TelegramRow({ linked, chatTitle, onLink, onTest, onUnlink, linkLabel, busy }: {
  linked: boolean; chatTitle: string | null; onLink: () => void; onTest: () => void; onUnlink: () => void; linkLabel: string; busy: boolean;
}) {
  return linked ? (
    <div className="flex flex-wrap items-center gap-2 text-sm">
      <span className="flex items-center gap-1.5 text-emerald-400 min-w-0"><Send className="w-4 h-4 shrink-0" /><span className="truncate">{chatTitle ?? "Telegram vinculado"}</span></span>
      <span className="flex gap-1.5 ml-auto">
        <button onClick={onTest} disabled={busy} className={`${smallBtn} bg-slate-700/70 text-slate-200 hover:bg-slate-600`}><BellRing className="w-3.5 h-3.5" /> Probar</button>
        <button onClick={onUnlink} disabled={busy} className={`${smallBtn} text-slate-400 hover:text-red-400`}><Unlink className="w-3.5 h-3.5" /> Desvincular</button>
      </span>
    </div>
  ) : (
    <button onClick={onLink} disabled={busy} className={`${smallBtn} bg-[#229ED9]/15 text-[#5fc2f0] hover:bg-[#229ED9]/25`}>
      {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Link2 className="w-3.5 h-3.5" />} {linkLabel}
    </button>
  );
}

// ── Panel ────────────────────────────────────────────────────────────────────

type Linking = { kind: "group"; teamId: number; teamName: string; link: TelegramLink } | { kind: "private"; link: TelegramLink } | null;

export function TeamsPanel() {
  const { toast } = useToast();
  const onErr = useErrToast();
  const [linking, setLinking] = useState<Linking>(null);
  const teams = useWorkTeamsPolling(linking?.kind === "group");
  const tg = useTelegramStatus(true, linking?.kind === "private");
  const del = useDeleteTeam();
  const linkTeam = useLinkTeamTelegram(), unlinkTeam = useUnlinkTeamTelegram(), testTeam = useTestTeamTelegram();
  const linkAdmin = useLinkAdminTelegram(), unlinkAdmin = useUnlinkAdminTelegram(), testAdmin = useTestAdminTelegram();
  const [editing, setEditing] = useState<WorkTeam | null | undefined>(undefined);
  const [botModal, setBotModal] = useState(false);
  const removeBot = useRemoveTrabajosBot();
  const hasLinks = !!tg.data?.admin.linked || !!teams.data?.some((t) => t.telegram.linked);

  const linkedNow = linking?.kind === "group"
    ? !!teams.data?.find((t) => t.id === linking.teamId)?.telegram.linked
    : linking?.kind === "private" ? !!tg.data?.admin.linked : false;

  // Si el usuario cierra la pestaña de Telegram y vuelve, refresca enseguida.
  useEffect(() => {
    if (!linking) return;
    const onFocus = () => { void teams.refetch(); void tg.refetch(); };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [linking, teams, tg]);

  const startTeamLink = async (t: WorkTeam) => {
    try { setLinking({ kind: "group", teamId: t.id, teamName: t.name, link: await linkTeam.mutateAsync(t.id) }); } catch (e) { onErr(e); }
  };
  const startAdminLink = async () => {
    try { setLinking({ kind: "private", link: await linkAdmin.mutateAsync() }); } catch (e) { onErr(e); }
  };
  const ok = (title: string) => toast({ title });

  return (
    <div className="space-y-4">
      {/* Avisos por Telegram */}
      <div className="bg-slate-800/50 border border-slate-700/50 rounded-xl p-4 space-y-3">
        <div className="flex items-center gap-2">
          <Send className="w-5 h-5 text-[#5fc2f0]" />
          <p className="font-semibold text-white">Avisos por Telegram</p>
        </div>
        {!tg.isLoading && (
          <div className="flex flex-wrap items-center gap-2 text-sm bg-slate-900/50 rounded-lg px-3 py-2">
            {tg.data?.botSource === "trabajos" ? (
              <>
                <span className="flex items-center gap-2 text-slate-200 flex-1 min-w-[12rem]"><Bot className="w-4 h-4 text-slate-400 shrink-0" /><span className="break-all">Bot de avisos: <b>@{tg.data.botUsername}</b></span></span>
                <span className="ml-auto flex gap-1.5">
                  <button onClick={() => setBotModal(true)} className={`${smallBtn} bg-slate-700/70 text-slate-200 hover:bg-slate-600`}>Cambiar</button>
                  <button
                    onClick={() => { if (confirm("¿Dejar de usar el bot propio? Los avisos volverán a salir por el bot de AVA y habrá que volver a vincular los grupos.")) removeBot.mutateAsync().then(() => ok("Bot propio quitado"), onErr); }}
                    className={`${smallBtn} text-slate-400 hover:text-red-400`}>Quitar</button>
                </span>
              </>
            ) : (
              <>
                <span className="flex items-start gap-2 text-slate-400 flex-1 min-w-[12rem]">
                  <Bot className="w-4 h-4 shrink-0 mt-0.5" />
                  <span>{tg.data?.botSource === "ava" ? <>Usando el bot de AVA (<b className="text-slate-300">@{tg.data.botUsername}</b>): los avisos se mezclan con AVA.</> : "Sin bot de Telegram."}</span>
                </span>
                <button onClick={() => setBotModal(true)} className={`${smallBtn} ml-auto bg-[#229ED9]/15 text-[#5fc2f0] hover:bg-[#229ED9]/25`}>
                  <KeyRound className="w-3.5 h-3.5" /> Usar un bot propio
                </button>
              </>
            )}
          </div>
        )}
        {tg.isLoading ? (
          <Loader2 className="w-4 h-4 animate-spin text-slate-500" />
        ) : !tg.data?.botConfigured ? (
          <p className="text-sm text-slate-400">
            Configura un bot propio para Trabajos (recomendado) o conecta el bot de tu negocio en{" "}
            <Link href="/integrations/telegram" className="text-blue-300 underline underline-offset-2">Integraciones → Telegram</Link>.
            Después podrás vincular un grupo a cada equipo.
          </p>
        ) : (
          <>
            <p className="text-sm text-slate-400">Cada equipo recibe en su grupo los trabajos nuevos, los cambios de fecha y las cancelaciones. A ti te llega cuando un trabajo se completa.</p>
            <div className="pt-1">
              <p className="text-xs text-slate-500 mb-1.5">Tus avisos (trabajos completados)</p>
              <TelegramRow
                linked={!!tg.data.admin.linked} chatTitle={tg.data.admin.chatTitle} linkLabel="Vincular mi Telegram"
                busy={linkAdmin.isPending || unlinkAdmin.isPending || testAdmin.isPending}
                onLink={() => void startAdminLink()}
                onTest={() => testAdmin.mutateAsync().then(() => ok("Mensaje de prueba enviado"), onErr)}
                onUnlink={() => unlinkAdmin.mutateAsync().then(() => ok("Telegram desvinculado"), onErr)}
              />
            </div>
          </>
        )}
      </div>

      {/* Técnicos sin cuenta (necesitan el bot) */}
      {tg.data?.botConfigured && <TechniciansSection />}

      {/* Equipos */}
      <div className="flex justify-between items-center gap-3">
        <p className="text-sm text-slate-400">Los técnicos solo ven las fichas asignadas a sus equipos.</p>
        <button onClick={() => setEditing(null)} className={`${primaryBtn} flex items-center gap-1.5 shrink-0`}><Plus className="w-4 h-4" /> Equipo</button>
      </div>
      {teams.data?.length === 0 && <EmptyState text="Aún no hay equipos." />}
      <div className="grid gap-3 sm:grid-cols-2">
        {teams.data?.map((t) => (
          <div key={t.id} className="bg-slate-800/50 border border-slate-700/50 rounded-xl p-4 space-y-3">
            <div className="flex items-center justify-between">
              <p className="font-semibold text-white flex items-center gap-2"><span className="w-3 h-3 rounded-full" style={{ background: t.color }} />{t.name}</p>
              <div className="flex gap-1">
                <button onClick={() => setEditing(t)} className="p-1.5 text-slate-400 hover:text-white" aria-label="Editar equipo"><Pencil className="w-4 h-4" /></button>
                <button
                  onClick={() => { if (confirm(`¿Eliminar el equipo «${t.name}»? Sus fichas quedarán sin asignar.`)) del.mutateAsync(t.id).catch(onErr); }}
                  className="p-1.5 text-slate-400 hover:text-red-400" aria-label="Eliminar equipo"
                ><Trash2 className="w-4 h-4" /></button>
              </div>
            </div>
            <p className="text-sm text-slate-400 flex items-center gap-1.5">
              <Users className="w-4 h-4 shrink-0" />
              {t.members.length || t.technicians?.length
                ? [...t.members.map((m) => m.name ?? m.email), ...(t.technicians ?? []).map((x) => `${x.name}${x.linked ? "" : " (pendiente)"}`)].join(", ")
                : "Sin miembros"}
            </p>
            {tg.data?.botConfigured && (
              <div className="pt-2 border-t border-slate-700/50">
                <TelegramRow
                  linked={t.telegram.linked} chatTitle={t.telegram.chatTitle} linkLabel="Vincular grupo de Telegram"
                  busy={(linkTeam.isPending && linkTeam.variables === t.id) || (testTeam.isPending && testTeam.variables === t.id)}
                  onLink={() => void startTeamLink(t)}
                  onTest={() => testTeam.mutateAsync(t.id).then(() => ok(`Prueba enviada al grupo de ${t.name}`), onErr)}
                  onUnlink={() => { if (confirm(`¿Dejar de avisar al grupo de ${t.name}?`)) unlinkTeam.mutateAsync(t.id).then(() => ok("Grupo desvinculado"), onErr); }}
                />
              </div>
            )}
          </div>
        ))}
      </div>

      {editing !== undefined && <TeamForm team={editing} onClose={() => setEditing(undefined)} />}
      {botModal && <BotSetupModal hasLinks={hasLinks} onClose={() => setBotModal(false)} />}
      {linking && (
        <LinkTelegramModal
          kind={linking.kind} teamName={linking.kind === "group" ? linking.teamName : undefined}
          link={linking.link} linked={linkedNow} onClose={() => setLinking(null)}
        />
      )}
    </div>
  );
}
