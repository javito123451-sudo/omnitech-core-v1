// Omni Trabajos — técnicos SIN cuenta de OmniTech (trabajan desde Telegram).
// Alta con nombre y teléfono, enlace de alta por WhatsApp y equipos.
import { useState } from "react";
import { Plus, Pencil, Trash2, Send, Check, Copy, Loader2, MessageCircle, Unlink, Power, HardHat } from "lucide-react";
import { useToast } from "@/hooks/use-toast";
import { Modal, Field, ErrorBanner, inputCls, primaryBtn, ghostBtn } from "@/components/fleet/fleetUi";
import {
  useTechnicians, useCreateTechnician, useUpdateTechnician, useTechnicianLink, useUnlinkTechnician, useDeleteTechnician,
  useTrabajosMeta, type WorkTechnician, type TechnicianLink,
} from "@/lib/trabajos/trabajosApi";

const smallBtn = "inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-medium transition-colors";

function TechnicianForm({ technician, onClose, onCreated }: {
  technician: WorkTechnician | null; onClose: () => void; onCreated: (t: { id: number; name: string; link: TechnicianLink }) => void;
}) {
  const { toast } = useToast();
  const { data: meta } = useTrabajosMeta();
  const create = useCreateTechnician();
  const update = useUpdateTechnician();
  const [name, setName] = useState(technician?.name ?? "");
  const [phone, setPhone] = useState(technician?.phone ?? "");
  const [teams, setTeams] = useState<Set<number>>(new Set(technician?.teams.map((t) => t.id) ?? []));
  const [err, setErr] = useState<string | null>(null);
  const toggle = (id: number) => setTeams((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });

  const submit = async () => {
    setErr(null);
    try {
      if (technician) {
        await update.mutateAsync({ id: technician.id, name: name.trim(), phone: phone.trim(), teamIds: [...teams] });
        toast({ title: "Técnico actualizado" });
        onClose();
      } else {
        const r = await create.mutateAsync({ name: name.trim(), phone: phone.trim() || undefined, teamIds: [...teams] });
        onCreated({ id: r.id, name: r.name, link: r.link });
      }
    } catch (e) { setErr((e as Error).message); }
  };

  return (
    <Modal title={technician ? "Editar técnico" : "Nuevo técnico"} onClose={onClose}>
      <ErrorBanner message={err} />
      {!technician && <p className="text-sm text-slate-400">No necesita cuenta ni correo: trabajará desde Telegram. Al guardar te doy el enlace para mandárselo por WhatsApp.</p>}
      <Field label="Nombre" htmlFor="tec-name">
        <input id="tec-name" className={inputCls} value={name} onChange={(e) => setName(e.target.value)} placeholder="Javy Montes" />
      </Field>
      <Field label="Teléfono (para mandarle el enlace por WhatsApp)" htmlFor="tec-phone">
        <input id="tec-phone" className={inputCls} value={phone} onChange={(e) => setPhone(e.target.value)} placeholder="612 345 678" inputMode="tel" />
      </Field>
      <div>
        <p className="text-xs text-slate-400 mb-2">Equipos (verá las fichas asignadas a ellos)</p>
        <div className="space-y-1">
          {meta?.teams.map((t) => (
            <label key={t.id} className="flex items-center gap-3 px-2 py-1.5 rounded-lg hover:bg-slate-700/50 cursor-pointer">
              <input type="checkbox" checked={teams.has(t.id)} onChange={() => toggle(t.id)} className="w-4 h-4 accent-blue-500" />
              <span className="w-2.5 h-2.5 rounded-full" style={{ background: t.color }} />
              <span className="text-sm text-slate-200">{t.name}</span>
            </label>
          ))}
          {meta?.teams.length === 0 && <p className="text-sm text-slate-500">Crea antes un equipo.</p>}
        </div>
      </div>
      <div className="flex justify-end gap-2">
        <button type="button" onClick={onClose} className={ghostBtn}>Cancelar</button>
        <button type="button" onClick={() => void submit()} disabled={!name.trim() || create.isPending || update.isPending} className={primaryBtn}>
          {technician ? "Guardar" : "Guardar y obtener enlace"}
        </button>
      </div>
    </Modal>
  );
}

function SendLinkModal({ name, link, linked, onClose }: { name: string; link: TechnicianLink; linked: boolean; onClose: () => void }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try { await navigator.clipboard.writeText(link.message); setCopied(true); setTimeout(() => setCopied(false), 1500); } catch { /* sin portapapeles */ }
  };
  const expires = new Date(link.expiresAt).toLocaleDateString("es-ES", { weekday: "long", day: "numeric", month: "long" });
  return (
    <Modal title={`Alta de ${name} en Telegram`} onClose={onClose}>
      {linked ? (
        <div className="text-center py-6 space-y-3">
          <div className="w-14 h-14 rounded-full bg-emerald-500/20 text-emerald-400 flex items-center justify-center mx-auto"><Check className="w-7 h-7" /></div>
          <p className="text-lg font-semibold text-white">¡{name.split(" ")[0]} ya está dentro!</p>
          <p className="text-sm text-slate-400">Le ha llegado el botón «Mis trabajos» en Telegram.</p>
          <button onClick={onClose} className={primaryBtn}>Hecho</button>
        </div>
      ) : (
        <div className="space-y-4">
          <a href={link.whatsappUrl} target="_blank" rel="noopener noreferrer"
            className="flex items-center justify-center gap-2 w-full py-3 rounded-xl bg-[#25D366] hover:bg-[#1fb757] text-black font-semibold">
            <MessageCircle className="w-4 h-4" /> Enviar por WhatsApp
          </a>
          <ol className="text-sm text-slate-300 space-y-1.5 list-decimal pl-5">
            <li>Mándale el enlace por WhatsApp (o cópialo y envíaselo como quieras).</li>
            <li>Él lo abre, se le abre Telegram con <b>@{link.botUsername ?? "el bot"}</b> y pulsa <b>Iniciar</b>.</li>
            <li>Listo: tendrá el botón <b>«Mis trabajos»</b> para ver y cerrar sus fichas.</li>
          </ol>
          <div className="bg-slate-900/60 border border-slate-700/60 rounded-xl p-3">
            <p className="text-xs text-slate-400 mb-2">Mensaje</p>
            <p className="text-sm text-slate-200 break-words">{link.message}</p>
            <button onClick={() => void copy()} className={`${smallBtn} mt-2 bg-slate-700 text-slate-200 hover:bg-slate-600`}>
              {copied ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />} {copied ? "Copiado" : "Copiar mensaje"}
            </button>
            <p className="text-[11px] text-slate-500 mt-2">El enlace caduca el {expires} y solo sirve una vez.</p>
          </div>
          <p className="flex items-center gap-2 text-xs text-slate-400"><Loader2 className="w-3.5 h-3.5 animate-spin" /> Esperando a que lo abra…</p>
        </div>
      )}
    </Modal>
  );
}

export function TechniciansSection() {
  const { toast } = useToast();
  const onErr = (e: unknown) => toast({ title: (e as Error).message, variant: "destructive" });
  const [sending, setSending] = useState<{ id: number; name: string; link: TechnicianLink } | null>(null);
  const techs = useTechnicians(true, !!sending);
  const update = useUpdateTechnician();
  const newLink = useTechnicianLink();
  const unlink = useUnlinkTechnician();
  const del = useDeleteTechnician();
  const [editing, setEditing] = useState<WorkTechnician | null | undefined>(undefined);
  const linkedNow = sending ? !!techs.data?.find((t) => t.id === sending.id)?.telegram.linked : false;

  const resend = async (t: WorkTechnician) => {
    try { setSending({ id: t.id, name: t.name, link: await newLink.mutateAsync(t.id) }); } catch (e) { onErr(e); }
  };

  return (
    <div className="bg-slate-800/50 border border-slate-700/50 rounded-xl p-4 space-y-3">
      <div className="flex items-center justify-between gap-2">
        <p className="font-semibold text-white flex items-center gap-2"><HardHat className="w-5 h-5 text-amber-400" /> Técnicos por Telegram</p>
        <button onClick={() => setEditing(null)} className={`${smallBtn} bg-blue-600 text-white hover:bg-blue-500`}><Plus className="w-3.5 h-3.5" /> Técnico</button>
      </div>
      <p className="text-sm text-slate-400">Sin cuenta ni correo: les mandas un enlace por WhatsApp y trabajan sus fichas desde Telegram.</p>
      {techs.data?.length === 0 && <p className="text-sm text-slate-500">Aún no hay técnicos.</p>}
      <ul className="divide-y divide-slate-700/50">
        {techs.data?.map((t) => (
          <li key={t.id} className={`py-3 space-y-2 ${t.active ? "" : "opacity-50"}`}>
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0">
                <p className="font-medium text-slate-100">{t.name}{!t.active && <span className="ml-2 text-xs text-slate-500">(desactivado)</span>}</p>
                <p className="text-xs text-slate-400">{t.phone ?? "Sin teléfono"}{t.teams.length ? ` · ${t.teams.map((x) => x.name).join(", ")}` : " · Sin equipo"}</p>
              </div>
              <div className="flex gap-1 shrink-0">
                <button onClick={() => setEditing(t)} className="p-1.5 text-slate-400 hover:text-white" aria-label={`Editar ${t.name}`}><Pencil className="w-4 h-4" /></button>
                <button
                  onClick={() => update.mutateAsync({ id: t.id, active: !t.active }).then(() => toast({ title: t.active ? "Técnico desactivado" : "Técnico activado" }), onErr)}
                  className="p-1.5 text-slate-400 hover:text-amber-300" aria-label={t.active ? `Desactivar ${t.name}` : `Activar ${t.name}`}><Power className="w-4 h-4" /></button>
                <button
                  onClick={() => { if (confirm(`¿Eliminar a ${t.name}? Su actividad pasada se conserva.`)) del.mutateAsync(t.id).catch(onErr); }}
                  className="p-1.5 text-slate-400 hover:text-red-400" aria-label={`Eliminar ${t.name}`}><Trash2 className="w-4 h-4" /></button>
              </div>
            </div>
            {t.telegram.linked ? (
              <div className="flex flex-wrap items-center gap-2 text-xs">
                <span className="flex items-center gap-1.5 text-emerald-400"><Send className="w-3.5 h-3.5" /> En Telegram{t.telegram.username ? ` (@${t.telegram.username})` : ""}</span>
                <button
                  onClick={() => { if (confirm(`¿Desvincular el Telegram de ${t.name}? Dejará de ver sus fichas hasta que abra un enlace nuevo.`)) unlink.mutateAsync(t.id).then(() => toast({ title: "Telegram desvinculado" }), onErr); }}
                  className={`${smallBtn} ml-auto text-slate-400 hover:text-red-400`}><Unlink className="w-3.5 h-3.5" /> Desvincular</button>
              </div>
            ) : (
              <div className="flex flex-wrap items-center gap-2 text-xs">
                <span className="text-amber-300">⏳ Pendiente de abrir el enlace</span>
                <button onClick={() => void resend(t)} disabled={newLink.isPending} className={`${smallBtn} ml-auto bg-[#25D366]/15 text-[#4be38a] hover:bg-[#25D366]/25`}>
                  <MessageCircle className="w-3.5 h-3.5" /> Enviar enlace
                </button>
              </div>
            )}
          </li>
        ))}
      </ul>
      {editing !== undefined && (
        <TechnicianForm technician={editing} onClose={() => setEditing(undefined)}
          onCreated={(c) => { setEditing(undefined); setSending(c); }} />
      )}
      {sending && <SendLinkModal name={sending.name} link={sending.link} linked={linkedNow} onClose={() => setSending(null)} />}
    </div>
  );
}
