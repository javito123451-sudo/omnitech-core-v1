// Omni Trabajos — gestión de equipos (quién ve qué fichas).
import { useState } from "react";
import { Plus, Pencil, Trash2, Users } from "lucide-react";
import { useToast } from "@/hooks/use-toast";
import { Modal, Field, ErrorBanner, EmptyState, inputCls, primaryBtn, ghostBtn } from "@/components/fleet/fleetUi";
import { useWorkTeams, useOrgMembers, useCreateTeam, useUpdateTeam, useDeleteTeam, type WorkTeam } from "@/lib/trabajos/trabajosApi";

const COLORS = ["#3b82f6", "#10b981", "#f59e0b", "#ef4444", "#8b5cf6", "#ec4899", "#14b8a6", "#64748b"];
const ROLE_LABEL: Record<string, string> = { tecnico: "Técnico", owner: "Owner", admin: "Admin", manager: "Manager", member: "Miembro" };

function TeamForm({ team, onClose }: { team: WorkTeam | null; onClose: () => void }) {
  const { toast } = useToast();
  const members = useOrgMembers(true);
  const create = useCreateTeam();
  const update = useUpdateTeam();
  const [name, setName] = useState(team?.name ?? "");
  const [color, setColor] = useState(team?.color ?? COLORS[0]!);
  const [selected, setSelected] = useState<Set<number>>(new Set(team?.members.map((m) => m.userId) ?? []));
  const [err, setErr] = useState<string | null>(null);

  const toggle = (id: number) => setSelected((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const submit = async () => {
    setErr(null);
    try {
      if (team) await update.mutateAsync({ id: team.id, name: name.trim(), color, memberIds: [...selected] });
      else await create.mutateAsync({ name: name.trim(), color, memberIds: [...selected] });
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
          {members.data?.length === 0 && <p className="text-sm text-slate-500">No hay miembros. Invita técnicos desde Ajustes.</p>}
        </div>
      </div>
      <div className="flex justify-end gap-2">
        <button type="button" onClick={onClose} className={ghostBtn}>Cancelar</button>
        <button type="button" onClick={() => void submit()} disabled={!name.trim() || create.isPending || update.isPending} className={primaryBtn}>Guardar</button>
      </div>
    </Modal>
  );
}

export function TeamsPanel() {
  const { toast } = useToast();
  const teams = useWorkTeams(true);
  const del = useDeleteTeam();
  const [editing, setEditing] = useState<WorkTeam | null | undefined>(undefined);

  return (
    <div className="space-y-3">
      <div className="flex justify-between items-center">
        <p className="text-sm text-slate-400">Los técnicos solo ven las fichas asignadas a sus equipos.</p>
        <button onClick={() => setEditing(null)} className={`${primaryBtn} flex items-center gap-1.5`}><Plus className="w-4 h-4" /> Equipo</button>
      </div>
      {teams.data?.length === 0 && <EmptyState text="Aún no hay equipos." />}
      <div className="grid gap-3 sm:grid-cols-2">
        {teams.data?.map((t) => (
          <div key={t.id} className="bg-slate-800/50 border border-slate-700/50 rounded-xl p-4">
            <div className="flex items-center justify-between">
              <p className="font-semibold text-white flex items-center gap-2"><span className="w-3 h-3 rounded-full" style={{ background: t.color }} />{t.name}</p>
              <div className="flex gap-1">
                <button onClick={() => setEditing(t)} className="p-1.5 text-slate-400 hover:text-white" aria-label="Editar equipo"><Pencil className="w-4 h-4" /></button>
                <button
                  onClick={() => { if (confirm(`¿Eliminar el equipo «${t.name}»? Sus fichas quedarán sin asignar.`)) del.mutateAsync(t.id).catch((e) => toast({ title: (e as Error).message, variant: "destructive" })); }}
                  className="p-1.5 text-slate-400 hover:text-red-400" aria-label="Eliminar equipo"
                ><Trash2 className="w-4 h-4" /></button>
              </div>
            </div>
            <p className="mt-2 text-sm text-slate-400 flex items-center gap-1.5">
              <Users className="w-4 h-4" />
              {t.members.length ? t.members.map((m) => m.name ?? m.email).join(", ") : "Sin miembros"}
            </p>
          </div>
        ))}
      </div>
      {editing !== undefined && <TeamForm team={editing} onClose={() => setEditing(undefined)} />}
    </div>
  );
}
