# Meta Lead Ads → CRM → AVA

Cuando alguien rellena el formulario de un anuncio de Facebook/Instagram de un
workspace, el lead entra solo en su CRM y AVA le escribe por WhatsApp con una
plantilla aprobada. Cuando el lead responde, entra por el webhook de WhatsApp de
siempre (se asocia a la ficha por teléfono) y AVA sigue su flujo hasta la cita.

## Piezas

| Pieza | Dónde |
|---|---|
| Webhook público `leadgen` | `GET/POST /api/meta-leads/webhook` — `src/routes/metaLeadAds.ts` |
| Administración por workspace | `/api/meta-lead-ads/{connect,status,stats,disconnect}` |
| Lógica | `src/metaLeads/` (`mapper.ts` puro, `graph.ts` Graph API, `processor.ts`) |
| Conexión (page_id + token cifrado) | `org_integrations`, slug `meta_lead_ads`, `external_id` = page_id |
| Leads recibidos | tabla `meta_ad_leads` (migración `0021_meta_ad_leads`) |
| Plantilla WhatsApp | tipo `ad_lead_welcome` en `utils/approvedWhatsAppTemplates.ts` |

Garantías:

- **Firma obligatoria**: sin `META_APP_SECRET` o con `X-Hub-Signature-256` inválida no se procesa nada (403/401).
- **Idempotencia**: `leadgen_id` único; si Meta reenvía el evento, no se duplica ni se vuelve a escribir al lead.
- **Dedupe**: si ya existe una ficha del workspace con el mismo teléfono (últimos 9 dígitos) o email, se reutiliza y se le añaden las respuestas.
- **RGPD**: solo se envía WhatsApp si el formulario trae consentimiento (pregunta o casilla con "whatsapp"/"consent" en el nombre, o el campo indicado en `consentFieldKey`). Sin consentimiento → `pending_contact`.
- **Ventana de 24 h**: el primer mensaje es siempre una plantilla aprobada, nunca texto libre.

## Variables de entorno (Render)

| Variable | Valor |
|---|---|
| `META_APP_SECRET` | Ya existe (webhook de WhatsApp). Si los leads van por la misma app de Meta, no hay que tocarla. |
| `META_LEADS_VERIFY_TOKEN` | Cadena aleatoria larga; la misma que se pone en Meta Developers. |
| `META_GRAPH_VERSION` | `v25.0` (opcional; es el valor por defecto). |
| `WHATSAPP_TEMPLATE_AD_LEAD_WELCOME` | Nombre exacto de la plantilla aprobada (idioma `WHATSAPP_TEMPLATE_LANGUAGE`, por defecto `es_ES`). Variables: `{{1}}` nombre del lead, `{{2}}` nombre del negocio. |

## Configuración en Meta Developers (una vez)

1. App de Meta → **Webhooks** → objeto **Page** → *Subscribe to this object*:
   - Callback URL: `https://<api>/api/meta-leads/webhook`
   - Verify token: el valor de `META_LEADS_VERIFY_TOKEN`
2. Suscribir el campo **`leadgen`**.
3. Permisos que necesita el token de página: `leads_retrieval`, `pages_manage_metadata`, `pages_show_list`, `pages_read_engagement`.
   - Con páginas propias (administradas por quien tiene rol en la app) basta el acceso estándar.
   - Para páginas de clientes hace falta acceso avanzado → **verificación del negocio** + revisión de la app (fase siguiente, junto con el OAuth "Conectar con Facebook").

## Conectar una página a un workspace

```http
POST /api/meta-lead-ads/connect
{ "pageId": "1234567890", "pageAccessToken": "EAAG...", "consentFieldKey": "acepto_whatsapp" }
```

Valida el token contra la Graph API, suscribe la página a `leadgen` y guarda el token cifrado (AES-256-GCM). `consentFieldKey` es opcional.

## Probar de punta a punta

1. Conectar la página (paso anterior) y comprobar `GET /api/meta-lead-ads/status` (`setup.*Configured` en `true`).
2. Abrir la **Lead Ads Testing Tool** de Meta (`developers.facebook.com/tools/lead-ads-testing`), elegir la página y el formulario y **crear un lead de prueba** con un móvil propio y la casilla de consentimiento marcada.
3. En segundos debe aparecer:
   - la ficha en el CRM con fuente `meta_lead_ads`,
   - el WhatsApp de bienvenida en el móvil,
   - el evento `lead_received` en los eventos de integración.
4. Responder al WhatsApp → AVA continúa la conversación.
5. `GET /api/meta-lead-ads/stats` muestra totales, % contactados/respondieron/con cita y tiempo medio de primer contacto.

## Fuera de alcance (siguientes fases)

- OAuth "Conectar con Facebook" para que cada cliente conecte su página sin copiar tokens.
- Conversions API: devolver a Meta qué leads acabaron en cita/venta.
- Panel visual en el frontend (de momento: CRM filtrando por fuente `meta_lead_ads` + endpoint `/stats`).
- Google Ads.
