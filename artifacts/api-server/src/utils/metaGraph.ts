/**
 * Versión ÚNICA de la Graph API de Meta para todo el backend (WhatsApp Cloud
 * API, Lead Ads, etc.). Antes cada archivo llevaba "v19.0" escrito a mano —
 * una versión ya retirada por Meta. Ahora se configura en un solo sitio:
 *
 *   META_GRAPH_VERSION=v25.0   (por defecto; disponible hasta julio de 2028)
 *
 * Para subir de versión en el futuro basta con cambiar la variable en Render.
 */

export const DEFAULT_META_GRAPH_VERSION = "v25.0";

export function metaGraphVersion(): string {
  const raw = (process.env.META_GRAPH_VERSION || DEFAULT_META_GRAPH_VERSION).trim();
  return raw.startsWith("v") ? raw : `v${raw}`;
}

/** Base sin barra final: `https://graph.facebook.com/v25.0` */
export function metaGraphBase(): string {
  return `https://graph.facebook.com/${metaGraphVersion()}`;
}
