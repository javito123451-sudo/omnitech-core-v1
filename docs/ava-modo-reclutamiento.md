# AVA — Modo reclutamiento (ayudante de montador y comercial)

AVA atiende en el mismo número de WhatsApp y en el mismo bot de Telegram a dos públicos:

- **Comercial** (por defecto): el asistente de siempre.
- **Reclutamiento**: candidatos al puesto de ayudante de montaje de cocinas y carpintería. AVA se presenta como "el equipo de montaje" de Paco y nunca menciona OmniTech, IA, software ni precios.

## Cómo se activa

`recruitment/recruitmentMode.ts` decide el modo de cada mensaje y lo guarda por conversación en `ava_conversation_state` (org + canal + `external_id`):

- Entra en reclutamiento con palabras claras: montador, ayudante, Milanuncios, oferta de trabajo/empleo, carpintería, "busco trabajo"…
- Las palabras ambiguas (anuncio, puesto, entrevista, cocinas) solo cuentan si van con contexto de empleo. Por ejemplo, "vi vuestro anuncio en Facebook" sigue siendo comercial.
- Una vez activo, se mantiene aunque el candidato no repita las palabras clave.
- Vuelve a comercial si pregunta claramente por el software o por OmniTech para su negocio.

## Qué hace en reclutamiento

1. Pregunta, de una en una: nombre, zona, experiencia, herramienta eléctrica, carnet B y disponibilidad.
2. Ofrece huecos con `get_interview_slots` (de lunes a viernes, hora de Madrid, con 2 h de margen como mínimo; un hueco no se ofrece si ya hay otra cita a esa hora).
3. Agenda con `create_appointment` como **cita de invitado** (`client_id` null), con título "Entrevista ayudante montador", 30 min y el resumen del candidato en la descripción.
4. Avisa a Paco con `register_candidate`: le manda el resumen por Telegram y deja una notificación en el panel. Si no hay hueco, deja al candidato en lista de espera.

Una vez agendada, AVA no crea una segunda entrevista para el mismo candidato: si el modelo lo intenta, por ejemplo tras un "ok", el código lo bloquea y le devuelve la que ya existe. Si Meta o Telegram reenvían un mensaje, por ejemplo al despertar Render, se ignora el repetido.

## Recordatorio por WhatsApp

La tarde anterior a la entrevista, desde las 18:00 de Madrid, el candidato recibe un recordatorio con día, hora y lugar. Si no se le pudo recordar ayer, se le recuerda esa misma mañana con al menos 1 h de margen. No se recuerdan las entrevistas agendadas hace menos de 3 h.

- Cada cita se marca de forma atómica (`appointments.reminder_sent_at`, migración `0020`), así que el recordatorio sale una sola vez.
- Lo lanza un tick residente cada 15 minutos y, para cuando Render free está dormido, el workflow `.github/workflows/recruitment-reminders.yml` (18:35, 20:35 y 08:15 de Madrid), que llama a `/api/internal/cron/recruitment-reminders`.
- Primero se intenta un mensaje normal. Si Meta lo rechaza porque han pasado más de 24 h desde el último mensaje del candidato, se usa la plantilla `WHATSAPP_TEMPLATE_INTERVIEW_REMINDER` (`{{1}}` nombre, `{{2}}` fecha y hora). Si tampoco se puede, Paco recibe un aviso por Telegram para escribirle él.

En este modo no se crean clientes ni leads en el CRM, no se puntúa el lead y "vale/ok" no se toma como aceptación de un presupuesto.

## Configuración (Render)

| Variable | Obligatoria | Qué es |
|---|---|---|
| `RECRUITMENT_ADMIN_TELEGRAM_CHAT_ID` | Sí, para el aviso por Telegram | `chat_id` de Paco. Antes tiene que haber escrito `/start` al bot del workspace. |
| `RECRUITMENT_ADMIN_TELEGRAM_BOT_TOKEN` | No | Token de un bot dedicado a los avisos (BotFather). Si no está, se usa el bot de Telegram del workspace y, si no hay, `TELEGRAM_BOT_TOKEN`. |
| `RECRUITMENT_INTERVIEW_LOCATION` | No | Dirección de la entrevista. Si no está, AVA responde "Paco te confirma el sitio por aquí antes de la entrevista" y nunca se la inventa. |
| `WHATSAPP_TEMPLATE_INTERVIEW_REMINDER` | No | Plantilla aprobada por Meta para el recordatorio fuera de la ventana de 24 h. |
| `CRON_SECRET` | Para el workflow | Mismo valor en Render y en los secrets de GitHub (`CRON_SECRET`, `API_BASE_URL`). |
| `RECRUITMENT_INTERVIEW_HOURS` | No | Horas de entrevista separadas por comas. Por defecto `10:00,11:00,12:00,17:00,18:00`. |

El `chat_id` tiene que haber escrito `/start` al bot que envía el aviso (el dedicado, si se configura). La migración `0019_ava_conversation_state` se aplica en el deploy con `drizzle-kit migrate`.

## Tests

- `recruitment/__tests__/recruitmentMode.test.ts`: detección, cambio de modo, huecos y resumen.
- `skills/__tests__/channelFilter.test.ts`: aislamiento del catálogo `recruitment`.
- `recruitment/__tests__/recruitmentConversation.integration.test.ts`: conversación completa por WhatsApp y por Telegram contra un Postgres real.

## Puesto de comercial

El modo reclutamiento tiene dos puestos, guardados en `ava_conversation_state.data.role`:

| | Montador | Comercial |
|---|---|---|
| Entra con | montador, ayudante, carpintería, Milanuncios… | "comercial", "vendedor" o "ventas" **con contexto de empleo** (anuncio, puesto, trabajo, oferta…). "Quiero hablar con un comercial" sigue siendo un cliente. |
| Se presenta como | el equipo de montaje (sin mencionar OmniTech) | el equipo de OmniTech Core (puede explicar qué es AVA, porque es lo que venderá) |
| Preguntas | nombre, zona, experiencia, herramienta eléctrica, carnet B, disponibilidad | nombre, zona, experiencia en ventas, tipo de venta, disponibilidad, vehículo |
| Sale del modo si | pregunta por el software o los precios para su negocio | pregunta por AVA para **su** negocio (hablar de software no le saca) |
| Cita | "Entrevista ayudante montador" | "Entrevista comercial" |

Comisiones y condiciones económicas: AVA nunca las da y responde "Eso lo vemos en la entrevista con Paco". Los avisos a Telegram (💼 / 🧰), los recordatorios y la agenda de Paco funcionan igual para los dos puestos.
