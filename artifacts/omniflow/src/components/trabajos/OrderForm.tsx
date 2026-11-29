// Omni Trabajos — alta y edición de una ficha de trabajo.
import { useState } from "react";
import { useToast } from "@/hooks/use-toast";
import { Modal, Field, ErrorBanner, inputCls, primaryBtn, ghostBtn } from "@/components/fleet/fleetUi";
import {
  useCreateOrder, useUpdateOrder, useTrabajosMeta, useWorkClients,
  type WorkOrderDetail, type ClientLite,
} from "@/lib/trabajos/trabajosApi";

/** ISO → valor de <input type="datetime-local"> en hora local. */
function toLocalInput(iso: string | null): string {
  if (!iso) return "";
  const d = new Date(iso);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function OrderForm({ initial, onClose, onCreated }: {
  initial?: WorkOrderDetail | null; onClose: () => void; onCreated?: (id: number) => void;
}) {
  const { toast } = useToast();
  const { data: meta } = useTrabajosMeta();
  const create = useCreateOrder();
  const update = useUpdateOrder();
  const editing = !!initial;

  const [title, setTitle] = useState(initial?.title ?? "");
  const [when, setWhen] = useState(toLocalInput(initial?.scheduledAt ?? null));
  const [duration, setDuration] = useState(initial?.durationMin ? String(initial.durationMin) : "");
  const [address, setAddress] = useState(initial?.address ?? "");
  const [teamId, setTeamId] = useState(initial?.assignedTeamId ? String(initial.assignedTeamId) : "");
  const [notes, setNotes] = useState(initial?.notes ?? "");
  const [template, setTemplate] = useState("");
  const [itemsText, setItemsText] = useState("");
  const [mode, setMode] = useState<"client" | "guest">(initial && !initial.clientId && initial.guestName ? "guest" : "client");
  const [client, setClient] = useState<ClientLite | null>(initial?.client ?? null);
  const [clientQ, setClientQ] = useState("");
  const [guestName, setGuestName] = useState(initial?.guestName ?? "");
  const [guestPhone, setGuestPhone] = useState(initial?.guestPhone ?? "");
  const [err, setErr] = useState<string | null>(null);
  const clients = useWorkClients(clientQ, mode === "client" && !client);

  const submit = async () => {
    setErr(null);
    if (!title.trim()) { setErr("Pon un título a la ficha."); return; }
    const base = {
      title: title.trim(),
      scheduledAt: when ? new Date(when).toISOString() : null,
      durationMin: duration ? Number(duration) : null,
      address: address.trim(),
      assignedTeamId: teamId ? Number(teamId) : null,
      notes: notes.trim(),
      ...(mode === "client"
        ? { clientId: client?.id ?? null }
        : { clientId: null, guestName: guestName.trim(), guestPhone: guestPhone.trim() }),
    };
    try {
      if (editing && initial) {
        await update.mutateAsync({ id: initial.id, patch: base });
        toast({ title: "Ficha actualizada" });
        onClose();
      } else {
        const items = itemsText.split("\n").map((s) => s.trim()).filter(Boolean);
        const row = await create.mutateAsync({ ...base, template: template || undefined, checklistItems: items });
        toast({ title: "Ficha creada" });
        onCreated?.(row.id);
        onClose();
      }
    } catch (e) { setErr((e as Error).message); }
  };

  return (
    <Modal title={editing ? "Editar ficha" : "Nueva ficha de trabajo"} onClose={onClose}>
      <ErrorBanner message={err} />
      <Field label="Título" htmlFor="wo-title">
        <input id="wo-title" className={inputCls} value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Lavadero Ikea Detalles" />
      </Field>
      <div className="grid grid-cols-2 gap-3">
        <Field label="Fecha y hora" htmlFor="wo-when">
          <input id="wo-when" type="datetime-local" className={inputCls} value={when} onChange={(e) => setWhen(e.target.value)} />
        </Field>
        <Field label="Duración (min)" htmlFor="wo-dur">
          <input id="wo-dur" type="number" min={0} className={inputCls} value={duration} onChange={(e) => setDuration(e.target.value)} placeholder="120" />
        </Field>
      </div>
      <Field label="Dirección" htmlFor="wo-addr">
        <input id="wo-addr" className={inputCls} value={address} onChange={(e) => setAddress(e.target.value)} placeholder="C. de Eslovenia, 11, 28760 Madrid" />
      </Field>
      <Field label="Equipo asignado" htmlFor="wo-team" hint={meta?.teams.length ? undefined : "Crea equipos en la pestaña Equipos."}>
        <select id="wo-team" className={inputCls} value={teamId} onChange={(e) => setTeamId(e.target.value)}>
          <option value="">Sin asignar</option>
          {meta?.teams.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
        </select>
      </Field>

      <div>
        <div className="flex gap-2 mb-2">
          {(["client", "guest"] as const).map((m) => (
            <button key={m} type="button" onClick={() => setMode(m)}
              className={`px-3 py-1 rounded-lg text-xs font-medium ${mode === m ? "bg-blue-600 text-white" : "bg-slate-700 text-slate-300"}`}>
              {m === "client" ? "Cliente del CRM" : "Invitado"}
            </button>
          ))}
        </div>
        {mode === "client" ? (
          client ? (
            <div className="flex items-center justify-between bg-slate-700/60 rounded-lg px-3 py-2 text-sm text-slate-200">
              <span>{client.name}{client.phone ? ` · ${client.phone}` : ""}</span>
              <button type="button" onClick={() => setClient(null)} className="text-xs text-slate-400 hover:text-white">Cambiar</button>
            </div>
          ) : (
            <div className="space-y-1">
              <input className={inputCls} value={clientQ} onChange={(e) => setClientQ(e.target.value)} placeholder="Buscar cliente (opcional)…" aria-label="Buscar cliente" />
              {clientQ.trim() && clients.data?.map((c) => (
                <button key={c.id} type="button" onClick={() => { setClient(c); setClientQ(""); }}
                  className="w-full text-left px-3 py-1.5 rounded-lg text-sm text-slate-300 hover:bg-slate-700">
                  {c.name} <span className="text-slate-500">{c.phone ?? c.email}</span>
                </button>
              ))}
            </div>
          )
        ) : (
          <div className="grid grid-cols-2 gap-3">
            <input className={inputCls} value={guestName} onChange={(e) => setGuestName(e.target.value)} placeholder="Nombre" aria-label="Nombre del invitado" />
            <input className={inputCls} value={guestPhone} onChange={(e) => setGuestPhone(e.target.value)} placeholder="Teléfono" inputMode="tel" aria-label="Teléfono del invitado" />
          </div>
        )}
      </div>

      {!editing && (
        <>
          <Field label="Plantilla de checklist" htmlFor="wo-tpl">
            <select id="wo-tpl" className={inputCls} value={template} onChange={(e) => setTemplate(e.target.value)}>
              <option value="">Ninguna</option>
              {meta?.templates.map((t) => <option key={t.key} value={t.key}>{t.label} ({t.items.length} tareas)</option>)}
            </select>
          </Field>
          <Field label="Tareas extra (una por línea)" htmlFor="wo-items">
            <textarea id="wo-items" rows={3} className={inputCls} value={itemsText} onChange={(e) => setItemsText(e.target.value)} placeholder={"Refuerzo de pared\nCambiar a enchufes dobles x2"} />
          </Field>
        </>
      )}
      <Field label="Notas" htmlFor="wo-notes">
        <textarea id="wo-notes" rows={2} className={inputCls} value={notes} onChange={(e) => setNotes(e.target.value)} />
      </Field>

      <div className="flex justify-end gap-2 pt-1">
        <button type="button" onClick={onClose} className={ghostBtn}>Cancelar</button>
        <button type="button" onClick={() => void submit()} disabled={create.isPending || update.isPending} className={primaryBtn}>
          {editing ? "Guardar" : "Crear ficha"}
        </button>
      </div>
    </Modal>
  );
}
