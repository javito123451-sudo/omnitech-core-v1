// ═══════════════════════════════════════════════════════════════════════════
//  Copia de seguridad diaria = snapshot de Neon
//
//  En Render free el disco se borra en cada despliegue/hibernación y no hay
//  pg_dump, así que las copias en archivo (backupEngine full_db) no servían.
//  En su lugar pedimos a Neon un snapshot de la rama de producción.
//
//  El plan gratuito de Neon solo admite 1 snapshot manual y no deja
//  programarlos, así que cada día SUSTITUIMOS el snapshot gestionado por
//  uno nuevo (nombre "auto-AAAA-MM-DD"). Solo se tocan snapshots cuyo
//  nombre empieza por "auto-" o "manual-" (los que creamos nosotros); uno
//  creado a mano con otro nombre nunca se borra.
//
//  Config (Render):
//    NEON_API_KEY     → clave de API de Neon (obligatoria; sin ella se omite)
//    NEON_PROJECT_ID  → p. ej. purple-poetry-33072290
//    NEON_BRANCH_ID   → p. ej. br-silent-morning-b2sdm7qd (rama production)
// ═══════════════════════════════════════════════════════════════════════════

const NEON_API = "https://console.neon.tech/api/v2";
const MANAGED_PREFIXES = ["auto-", "manual-"];

export interface NeonSnapshot { id: string; name: string; created_at: string }

export type SnapshotOutcome =
  | { status: "skipped"; reason: string }
  | { status: "already_today"; snapshot: NeonSnapshot }
  | { status: "created"; snapshot: NeonSnapshot; replaced: string[] };

function madridDate(d: Date): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Madrid" }).format(d);
}

export function isManaged(name: string): boolean {
  return MANAGED_PREFIXES.some((p) => name.startsWith(p));
}

/**
 * Decisión pura: dado el listado actual, ¿hay que crear uno hoy y cuáles se
 * borran antes para dejar sitio?
 */
export function planDailySnapshot(existing: NeonSnapshot[], now: Date): {
  createName: string | null;
  toDelete: NeonSnapshot[];
  todays: NeonSnapshot | null;
} {
  const today = madridDate(now);
  const todays = existing.find((s) => s.name === `auto-${today}`) ?? null;
  if (todays) return { createName: null, toDelete: [], todays };
  return {
    createName: `auto-${today}`,
    toDelete: existing.filter((s) => isManaged(s.name)),
    todays: null,
  };
}

async function neon<T>(method: string, path: string, key: string): Promise<T> {
  const res = await fetch(`${NEON_API}${path}`, {
    method,
    headers: { Authorization: `Bearer ${key}`, Accept: "application/json" },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Neon ${method} ${path} → HTTP ${res.status}: ${text.slice(0, 300)}`);
  return (text ? JSON.parse(text) : {}) as T;
}

export async function runDailyNeonSnapshot(now = new Date()): Promise<SnapshotOutcome> {
  const key     = process.env["NEON_API_KEY"];
  const project = process.env["NEON_PROJECT_ID"];
  const branch  = process.env["NEON_BRANCH_ID"];
  if (!key || !project || !branch) {
    return { status: "skipped", reason: "Faltan NEON_API_KEY / NEON_PROJECT_ID / NEON_BRANCH_ID" };
  }

  const list = await neon<{ snapshots?: NeonSnapshot[] }>("GET", `/projects/${project}/snapshots`, key);
  const plan = planDailySnapshot(list.snapshots ?? [], now);
  if (plan.todays) return { status: "already_today", snapshot: plan.todays };

  // Plan gratuito: 1 snapshot manual → se libera el hueco antes de crear.
  for (const s of plan.toDelete) {
    await neon("DELETE", `/projects/${project}/snapshots/${s.id}`, key);
  }
  const created = await neon<{ snapshot: NeonSnapshot }>(
    "POST",
    `/projects/${project}/branches/${branch}/snapshot?name=${encodeURIComponent(plan.createName!)}`,
    key,
  );
  return { status: "created", snapshot: created.snapshot, replaced: plan.toDelete.map((s) => s.name) };
}
