/**
 * Registro de copias de seguridad (panel Control Center → Backups).
 * El código (utils/backupEngine.ts) siempre la usó, pero ninguna migración
 * la creaba: en producción el backup diario fallaba con "Failed query".
 */
import { pgTable, serial, integer, text, bigint, jsonb, timestamp } from "drizzle-orm/pg-core";

export const backupJobsTable = pgTable("backup_jobs", {
  id:          serial("id").primaryKey(),
  type:        text("type").notNull(),
  status:      text("status").notNull(),
  orgId:       integer("org_id"),
  filePath:    text("file_path"),
  fileName:    text("file_name"),
  sizeBytes:   bigint("size_bytes", { mode: "number" }),
  checksum:    text("checksum"),
  rowCount:    integer("row_count"),
  error:       text("error"),
  triggeredBy: text("triggered_by"),
  metadata:    jsonb("metadata").$type<Record<string, unknown>>(),
  startedAt:   timestamp("started_at").notNull().defaultNow(),
  completedAt: timestamp("completed_at"),
  expiresAt:   timestamp("expires_at"),
});
