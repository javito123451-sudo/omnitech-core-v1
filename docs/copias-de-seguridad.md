# Copias de seguridad

## Copia diaria automática: snapshot de Neon
Cada día, la primera vez que el backend arranca o despierta (Render free hiberna), `runDailyBackupJob` pide a Neon un snapshot de la rama de producción llamado `auto-AAAA-MM-DD`. Si ya existe el de hoy, no hace nada.

El plan gratuito de Neon solo admite **1 snapshot manual** y no permite programarlos. Por eso, antes de crear el de hoy, se borra el anterior gestionado (nombre `auto-*` o `manual-*`). Un snapshot con otro nombre nunca se toca.

Cada ejecución queda registrada en `backup_jobs` (`type = 'neon_snapshot'`), visible en Control Center → Backups.

### Configuración (Render)
| Variable | Valor |
|---|---|
| `NEON_API_KEY` | Clave de API de Neon (Neon Console → Account settings → API keys). Es un secreto. |
| `NEON_PROJECT_ID` | `purple-poetry-33072290` |
| `NEON_BRANCH_ID` | `br-silent-morning-b2sdm7qd` (rama `production`) |

Si falta alguna, el job lo indica en el log y no hace nada, sin error.

### Restaurar
Neon Console → proyecto Omnitech-core → Backup & Restore → elegir el snapshot → Restore.

## Copias en archivo (manuales)
`POST /api/backups` sigue generando copias `config`, `audit` y `workspace` en JSON, y `full_db` con pg_dump. En Render free esos archivos **se pierden** en cada despliegue o hibernación: sirven para descargarlas en el momento, no como copia de seguridad.
