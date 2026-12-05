/**
 * Meta Lead Ads — cliente mínimo de la Graph API (fetch nativo, sin SDK).
 * La versión se configura con META_GRAPH_VERSION (por defecto v25.0).
 */

import type { MetaLeadDetails } from "./mapper";

export function graphBaseUrl(): string {
  const version = (process.env.META_GRAPH_VERSION || "v25.0").trim();
  return `https://graph.facebook.com/${version.startsWith("v") ? version : `v${version}`}`;
}

export class MetaGraphError extends Error {
  constructor(message: string, public readonly status: number, public readonly retryable: boolean) {
    super(message);
    this.name = "MetaGraphError";
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function graphRequest<T>(
  path: string,
  accessToken: string,
  init: { method?: "GET" | "POST" | "DELETE"; params?: Record<string, string> } = {},
): Promise<T> {
  const url = new URL(`${graphBaseUrl()}/${path.replace(/^\//, "")}`);
  for (const [k, v] of Object.entries(init.params ?? {})) url.searchParams.set(k, v);
  const res = await fetch(url, {
    method: init.method ?? "GET",
    // Token en cabecera, nunca en la URL (no acaba en logs de proxies).
    headers: { Authorization: `Bearer ${accessToken}` },
    signal: AbortSignal.timeout(15_000),
  });
  const data = (await res.json().catch(() => ({}))) as T & { error?: { message?: string; code?: number } };
  if (!res.ok || (data as { error?: unknown }).error) {
    const msg = data.error?.message ?? `HTTP ${res.status}`;
    const retryable = res.status >= 500 || res.status === 429 || data.error?.code === 4 || data.error?.code === 17;
    throw new MetaGraphError(msg, res.status, retryable);
  }
  return data;
}

/** Reintenta con backoff exponencial (1s, 2s, 4s) solo los errores transitorios. */
export async function withRetry<T>(fn: () => Promise<T>, attempts = 4, baseMs = 1000): Promise<T> {
  let lastErr: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      const retryable = err instanceof MetaGraphError ? err.retryable : true; // errores de red → reintentar
      if (!retryable || i === attempts - 1) break;
      await sleep(baseMs * 2 ** i);
    }
  }
  throw lastErr;
}

export function fetchLead(leadgenId: string, pageAccessToken: string): Promise<MetaLeadDetails> {
  return withRetry(() =>
    graphRequest<MetaLeadDetails>(encodeURIComponent(leadgenId), pageAccessToken, {
      params: {
        fields: "created_time,field_data,custom_disclaimer_responses,ad_id,ad_name,adset_id,campaign_id,campaign_name,form_id",
      },
    }),
  );
}

export function fetchPage(pageId: string, pageAccessToken: string): Promise<{ id: string; name?: string }> {
  return graphRequest<{ id: string; name?: string }>(encodeURIComponent(pageId), pageAccessToken, {
    params: { fields: "id,name" },
  });
}

/** Suscribe la app a los eventos `leadgen` de la página. */
export function subscribePageToLeadgen(pageId: string, pageAccessToken: string): Promise<{ success?: boolean }> {
  return graphRequest<{ success?: boolean }>(`${encodeURIComponent(pageId)}/subscribed_apps`, pageAccessToken, {
    method: "POST",
    params: { subscribed_fields: "leadgen" },
  });
}

export function unsubscribePage(pageId: string, pageAccessToken: string): Promise<{ success?: boolean }> {
  return graphRequest<{ success?: boolean }>(`${encodeURIComponent(pageId)}/subscribed_apps`, pageAccessToken, {
    method: "DELETE",
  });
}
