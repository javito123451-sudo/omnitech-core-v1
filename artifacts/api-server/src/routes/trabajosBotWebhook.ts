/**
 * Webhook público del bot propio de Omni Trabajos.
 * URL: POST /api/trabajos-bot/webhook/:secret   (Telegram lo llama sin sesión)
 *
 * El secreto de la URL identifica el workspace (work_notify_settings.bot_webhook_secret).
 * Este bot no es AVA: solo vincula chats (/vincular, /start CÓDIGO, /desvincular)
 * y envía avisos. A cualquier otro mensaje privado responde con una ayuda breve;
 * en grupos no contesta nada.
 */
import { Router } from "express";
import {
  handleTrabajosTelegramMessage, orgForTrabajosBotSecret, sendTelegramHtml, type TrabajosTgMessage,
} from "../services/trabajosTelegram";

export const trabajosBotWebhookRouter = Router();

const HELP =
  "👷 Soy el bot de avisos de <b>Omni Trabajos</b>.\n\n" +
  "• Aviso a cada equipo en su grupo de los trabajos nuevos, cambios de fecha y cancelaciones.\n" +
  "• Para vincular un grupo o tu chat, usa el botón de OmniTech → Trabajos → Equipos.\n\n" +
  "No contesto preguntas: para eso está la app.";

/** Procesa una actualización ya resuelta a su workspace. Exportado para los tests. */
export async function processTrabajosBotUpdate(orgId: number, update: { message?: TrabajosTgMessage }): Promise<void> {
  const msg = update.message;
  if (!msg?.chat) return;
  const handled = await handleTrabajosTelegramMessage(orgId, msg, "trabajos");
  if (handled) return;
  const isPrivate = !msg.chat.type || msg.chat.type === "private";
  if (isPrivate && msg.text) await sendTelegramHtml(orgId, String(msg.chat.id), HELP, "trabajos-bot: ayuda");
}

trabajosBotWebhookRouter.post("/webhook/:secret", (req, res) => {
  res.sendStatus(200); // Telegram necesita el 200 enseguida
  const secret = String(req.params["secret"] ?? "");
  const update = req.body as { message?: TrabajosTgMessage };
  void (async () => {
    try {
      const orgId = await orgForTrabajosBotSecret(secret);
      if (!orgId) return;
      await processTrabajosBotUpdate(orgId, update);
    } catch (err) {
      console.error("[Trabajos Bot] Error procesando update:", err);
    }
  })();
});
