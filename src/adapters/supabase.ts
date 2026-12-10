import { customerForEvent, readBillingState } from "../billing.js";
import type { Manteq } from "../index.js";
import { webhookHandler } from "./fetch.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type SupabaseProjectionOptions = {
  manteq: Manteq;
  /** The Manteq webhook endpoint's signing secret (whsec_...). */
  webhookSecret: string;
  /** Your project URL, https://<ref>.supabase.co. */
  supabaseUrl: string;
  /** The service role key. Keep it on the server; it bypasses row-level security. */
  serviceRoleKey: string;
  /** The schema that holds the tables from sql/supabase-manteq-billing.sql. Default "manteq". Add it to the API's exposed schemas. */
  schema?: string;
  /** Maps a customer's external reference to a Supabase user id. Default: the reference itself when it is a UUID; organizations are skipped. */
  userIdFor?: (reference: string) => string | null;
  toleranceSeconds?: number;
  fetch?: typeof fetch;
};

function projectUrl(raw: string) {
  const url = new URL(raw);
  const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
  if (url.protocol !== "https:" && !(local && url.protocol === "http:")) throw new Error("supabaseUrl must use https.");
  if (url.username || url.password || url.search || url.hash) throw new Error("supabaseUrl must not contain credentials, a query or a fragment.");
  return url.origin;
}

/**
 * Keeps Supabase tables in step with Manteq so row-level security can use
 * subscription state. Mount it as the Manteq webhook endpoint (a Supabase
 * Edge Function or any fetch-style route). On every verified delivery it reads
 * the customer's state from Manteq and writes it with `manteq.apply_snapshot`,
 * so late or repeated deliveries cannot leave stale access. Forged deliveries
 * get 400; a failed read or write gets 500 so Manteq retries.
 */
export function supabaseBillingProjection(opts: SupabaseProjectionOptions) {
  const origin = projectUrl(opts.supabaseUrl);
  const doFetch = opts.fetch ?? fetch;
  const schema = opts.schema ?? "manteq";
  const userIdFor = opts.userIdFor ?? ((reference: string) => (UUID.test(reference) ? reference : null));

  async function rpc(name: "apply_snapshot" | "forget_customer", body: Record<string, unknown>) {
    const res = await doFetch(`${origin}/rest/v1/rpc/${name}`, {
      method: "POST",
      redirect: "error",
      headers: { apikey: opts.serviceRoleKey, authorization: `Bearer ${opts.serviceRoleKey}`, "content-type": "application/json", "content-profile": schema },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`Supabase answered ${res.status}`);
  }

  async function project(customerId: string) {
    const syncedAt = new Date().toISOString();
    const state = await readBillingState(opts.manteq, customerId);
    // The reference is gone once the customer is deleted, so rows are found by customer id.
    if (state.customer.deleted) return rpc("forget_customer", { p_customer_id: state.customer.id });
    const userId = state.customer.reference ? userIdFor(state.customer.reference) : null;
    if (!userId) return;
    const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());
    await rpc("apply_snapshot", {
      p_user_id: userId,
      p_customer_id: state.customer.id,
      p_synced_at: syncedAt,
      p_subscriptions: state.subscriptions.map((s) => ({ id: s.id, status: s.status, price_id: s.priceId, quantity: s.quantity, current_period_end: iso(s.currentPeriodEnd), cancel_at_period_end: s.cancelAtPeriodEnd })),
      p_entitlements: state.entitlements.map((e) => ({ feature: e.feature, source: e.source, subscription_id: e.subscriptionId, expires_at: iso(e.expiresAt), limit: e.limit })),
    });
  }

  return webhookHandler({
    secret: opts.webhookSecret,
    toleranceSeconds: opts.toleranceSeconds,
    onEvent: async (event) => {
      const customerId = await customerForEvent(opts.manteq, event);
      if (customerId) await project(customerId);
    },
  });
}
