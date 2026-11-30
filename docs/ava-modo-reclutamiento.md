# AVA — Modo reclutamiento (ayudante de montador)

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

En este modo no se crean clientes ni leads en el CRM, no se puntúa el lead y "vale/ok" no se toma como aceptación de un presupuesto.

## Configuración (Render)

| Variable | Obligatoria | Qué es |
|---|---|---|
| `RECRUITMENT_ADMIN_TELEGRAM_CHAT_ID` | Sí, para el aviso por Telegram | `chat_id` de Paco. Antes tiene que haber escrito `/start` al bot del workspace. |
| `RECRUITMENT_ADMIN_TELEGRAM_BOT_TOKEN` | No | Token de un bot dedicado a los avisos (BotFather). Si no está, se usa el bot de Telegram del workspace y, si no hay, `TELEGRAM_BOT_TOKEN`. |
| `RECRUITMENT_INTERVIEW_HOURS` | No | Horas de entrevista separadas por comas. Por defecto `10:00,11:00,12:00,17:00,18:00`. |

El `chat_id` tiene que haber escrito `/start` al bot que envía el aviso (el dedicado, si se configura). La migración `0019_ava_conversation_state` se aplica en el deploy con `drizzle-kit migrate`.

## Tests

- `recruitment/__tests__/recruitmentMode.test.ts`: detección, cambio de modo, huecos y resumen.
- `skills/__tests__/channelFilter.test.ts`: aislamiento del catálogo `recruitment`.
- `recruitment/__tests__/recruitmentConversation.integration.test.ts`: conversación completa por WhatsApp y por Telegram contra un Postgres real.
