import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import type { ManteqEvent } from "./webhooks.js";
import { signedWebhook, type WebhookSignatureInput } from "./webhook-signature.js";

export const SDK_NAME = "manteq-ts";
export const SDK_VERSION = "0.6.0";
export const API_VERSION = "2026-11-23";
export const TAX_CATEGORIES = [
  "digital_services",
  "software",
  "education",
  "special_rate",
  "zero_rated",
  "exempt",
] as const;
export type TaxCategory = (typeof TAX_CATEGORIES)[number];

export type ManteqOptions = {
  apiKey: string;
  baseUrl?: string;
  fetch?: typeof fetch;
  apiVersion?: string;
  timeoutMs?: number;
  maxRetries?: number;
  maxResponseBytes?: number;
};

export type RequestOptions = { idempotencyKey?: string; organizationId?: string; signal?: AbortSignal };

export class ManteqApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly param?: string,
    public readonly requestId?: string,
    public readonly retryAfterSeconds?: number,
  ) {
    super(message);
    this.name = "ManteqApiError";
  }
}

export type Customer = {
  id: string;
  object: "customer";
  email: string;
  name: string | null;
  external_reference: string | null;
  created_at: string;
  /** Present once the customer was deleted. */
  deleted?: true;
  deleted_at?: string;
};

export type EntitlementCheckResult = {
  object: "entitlement_check";
  customer_id: string | null;
  customer_reference: string | null;
  evaluated_at: string;
  feature: string;
  allowed: boolean;
  source: "subscription" | "subscription_grace" | "override" | "none";
  limit: number | null;
  expires_at: string | null;
  subscription_id: string | null;
  status: string;
};

export type Refund = {
  id: string;
  object: "refund";
  order_id: string;
  amount: number;
  tax: number;
  currency: string;
  reason: string;
  status: "pending" | "succeeded" | "failed";
  source: "seller" | "admin" | "api" | "dispute";
  credit_note_id: string | null;
  created_at: string;
};

export type Seat = { id: string; object: "seat"; subscription_id: string; assignee: string; assigned_at: string; released_at: string | null };
export type SeatList = { object: "seat_list"; subscription_id: string; quantity: number; limit: number; assigned: number; available: number; active: boolean; holds?: boolean; data: Seat[] };

export type Checkout = {
  id: string;
  object: "checkout";
  url: string;
  status: "open" | "pending" | "unknown" | "succeeded" | "failed" | "expired";
  amount: number;
  currency: string;
  seller_of_record: string;
  simulated?: boolean;
  processor?: "manteq_simulator" | "paymob";
  simulated_payment_methods?: ("card" | "apple_pay" | "google_pay" | "wallet")[];
  legal: { seller_of_record_name: string; disclosure_template: { en: string; ar: string }; statement_descriptor: string | null; buyer_terms_url: string; refund_policy_url: string; privacy_url: string; buyer_terms_version: string };
  tax: { mode: "inclusive" | "exclusive"; category: string; rate_bps: number; subtotal: number; amount: number; total: number } | null;
  [key: string]: unknown;
};

export type ChildOrganization = {
  id: string;
  object: "organization";
  name: string;
  relationship: "self" | "child";
  status?: "draft" | "active" | "suspended" | "detached";
  external_reference?: string | null;
  verification_status?: string;
  live_payments_enabled?: boolean;
  granted_permissions?: string[];
  granted_environments?: ("test" | "live")[];
};

type Json = Record<string, unknown>;

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);
const DEFAULT_MAX_RESPONSE_BYTES = 10 * 1024 * 1024;
const MAX_RETRY_WAIT_MS = 30_000;

function parseRetryAfterMs(header: string | null): number | null {
  if (!header) return null;
  const trimmed = header.trim();
  if (!trimmed) return null;
  if (/^\d+$/.test(trimmed)) {
    const secs = Number(trimmed);
    return Number.isFinite(secs) && secs >= 0 ? secs * 1000 : null;
  }
  const at = Date.parse(trimmed);
  if (!Number.isFinite(at)) return null;
  return Math.max(0, at - Date.now());
}

async function readBoundedText(res: Response, maxBytes: number): Promise<string> {
  const len = Number(res.headers.get("content-length"));
  if (Number.isFinite(len) && len > maxBytes) {
    await res.body?.cancel?.().catch(() => {});
    throw new ManteqApiError(res.status || 502, "response_too_large", `Manteq API response exceeded ${maxBytes} bytes.`);
  }
  const reader = res.body?.getReader?.();
  if (!reader) {
    const text = await res.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw new ManteqApiError(res.status || 502, "response_too_large", `Manteq API response exceeded ${maxBytes} bytes.`);
    }
    return text;
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new ManteqApiError(res.status || 502, "response_too_large", `Manteq API response exceeded ${maxBytes} bytes.`);
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(out);
}

function validateBaseUrl(raw: string): string {
  const trimmed = raw.trim();
  const parsed = new URL(trimmed);
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") throw new Error("baseUrl must be an https URL.");
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error("baseUrl must not contain credentials, query parameters, or fragments.");
  }
  if (parsed.protocol === "http:" && !LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new Error("baseUrl must use https outside localhost.");
  }
  return trimmed.replace(/\/$/, "");
}

function seg(value: string): string {
  if (!value || value === "." || value === "..") throw new Error("Invalid path parameter.");
  return encodeURIComponent(value);
}

async function waitWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) throw new Error("Request aborted.");
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(t);
      reject(new Error("Request aborted."));
    };
    const t = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export class Manteq {
  #apiKey: string;
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly apiVersion: string;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly maxResponseBytes: number;

  constructor(options: ManteqOptions) {
    if (!options.apiKey || !options.apiKey.trim()) throw new Error("Manteq SDK requires an apiKey (mq_test_... or mq_live_...).");
    if (typeof window !== "undefined") throw new Error("The Manteq SDK is server-only. Call it from your backend, never from browser code.");
    this.#apiKey = options.apiKey;
    this.baseUrl = validateBaseUrl(options.baseUrl ?? "https://manteq.wareed.io");
    this.fetchImpl = options.fetch ?? fetch;
    this.apiVersion = options.apiVersion ?? API_VERSION;
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.maxRetries = Math.min(3, Math.max(0, options.maxRetries ?? 2));
    this.maxResponseBytes = Math.max(1024, Math.floor(options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES));
  }

  private async request<T>(method: "GET" | "POST" | "DELETE", path: string, body?: Json, opts: RequestOptions = {}): Promise<T> {
    if (opts.idempotencyKey !== undefined && !opts.idempotencyKey.trim()) {
      throw new Error("idempotencyKey cannot be blank.");
    }
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.#apiKey}`,
      "Manteq-Version": this.apiVersion,
      "Manteq-SDK": `${SDK_NAME}/${SDK_VERSION}`,
    };
    if (opts.organizationId) headers["Manteq-Organization-Id"] = opts.organizationId;
    if (method === "POST") {
      headers["Content-Type"] = "application/json";
      headers["Idempotency-Key"] = opts.idempotencyKey ?? randomUUID();
    }
    const payloadStr = method === "POST" ? JSON.stringify(body ?? {}) : undefined;
    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      if (opts.signal?.aborted) throw new Error("Request aborted.");
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);
      const onExternalAbort = () => controller.abort();
      opts.signal?.addEventListener("abort", onExternalAbort, { once: true });
      try {
        const res = await this.fetchImpl(`${this.baseUrl}/api/v1${path}`, {
          method,
          headers,
          body: payloadStr,
          redirect: "error",
          signal: controller.signal,
        });
        const retryAfterMs = parseRetryAfterMs(res.headers.get("retry-after"));
        const retryable = res.status === 429 || res.status >= 500;
        const maxRetryWait = Math.min(MAX_RETRY_WAIT_MS, this.timeoutMs);
        if (retryable && attempt < this.maxRetries && (retryAfterMs === null || retryAfterMs <= maxRetryWait)) {
          await res.body?.cancel?.().catch(() => {});
          const baseWait = retryAfterMs !== null ? retryAfterMs : Math.min(2_000, 150 * 2 ** attempt);
          const jitter = Math.floor(Math.random() * 50); // nosemgrep -- retry jitter, not a security value
          await waitWithSignal(baseWait + jitter, opts.signal);
          continue;
        }
        if (res.status >= 300 && res.status < 400) {
          await res.body?.cancel?.().catch(() => {});
          throw new ManteqApiError(res.status, "redirect_not_allowed", `Unexpected redirect (${res.status})`);
        }
        const raw = await readBoundedText(res, this.maxResponseBytes);
        let data: { error?: { code?: string; message?: string; param?: string; request_id?: string } };
        try {
          data = raw ? (JSON.parse(raw) as { error?: { code?: string; message?: string; param?: string; request_id?: string } }) : {};
        } catch (err) {
          if (res.ok) throw err;
          data = {};
        }
        if (!res.ok) {
          const retryAfterSeconds = retryAfterMs !== null ? Math.ceil(retryAfterMs / 1000) : undefined;
          throw new ManteqApiError(
            res.status,
            data?.error?.code ?? "api_error",
            data?.error?.message ?? `Manteq API error (${res.status})`,
            data?.error?.param,
            data?.error?.request_id,
            retryAfterSeconds,
          );
        }
        return data as T;
      } finally {
        clearTimeout(timer);
        opts.signal?.removeEventListener("abort", onExternalAbort);
      }
    }
    throw new ManteqApiError(500, "api_error", "Manteq API request exhausted retries.");
  }

  private q(params: Record<string, string | number | undefined>) {
    const s = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) if (v !== undefined) s.set(k, String(v));
    return s.size ? `?${s}` : "";
  }

  readonly checkouts = {
    create: (
      input:
        | { price_id: string; quantity?: number; coupon_code?: string; affiliate_code?: string; customer_email?: string; customer_reference?: string; success_url?: string; metadata?: Record<string, string>; amount?: never; line_items?: never; tax_mode?: never; tax_category?: never; mode?: never; recurring?: never }
        | { line_items: { price_id: string; quantity?: number }[]; coupon_code?: string; affiliate_code?: string; customer_email?: string; customer_reference?: string; success_url?: string; metadata?: Record<string, string>; price_id?: never; amount?: never; tax_mode?: never; tax_category?: never; mode?: never; recurring?: never }
        | { mode: "subscription"; amount: number; currency: string; description: string; recurring: { interval: "month" | "year"; interval_count?: number }; tax_category?: TaxCategory; tax_mode?: "exclusive" | "inclusive"; coupon_code?: string; affiliate_code?: string; customer_email?: string; customer_reference?: string; merchant_order_id?: string; success_url?: string; metadata?: Record<string, string>; price_id?: never; line_items?: never }
        | { mode?: "payment"; amount: number; currency: string; description?: string; tax_category?: TaxCategory; tax_mode?: "exclusive" | "inclusive"; coupon_code?: string; affiliate_code?: string; merchant_order_id?: string; customer_email?: string; customer_reference?: string; success_url?: string; metadata?: Record<string, string>; price_id?: never; line_items?: never; recurring?: never },
      opts?: RequestOptions,
    ) => this.request<Checkout>("POST", "/checkouts", input, opts),
    get: (id: string, opts?: RequestOptions) => this.request<Checkout>("GET", `/checkouts/${seg(id)}`, undefined, opts),
    embedSession: (id: string, input: { origin: string }, opts?: RequestOptions) =>
      this.request<{ id: string; object: "embed_session"; checkout_id: string; origin: string; url: string; expires_at: string }>("POST", `/checkouts/${seg(id)}/embed-session`, input, opts),
    pay: (
      id: string,
      input: {
        customer_email: string;
        customer_name: string;
        buyer_terms_accepted: true;
        method?: "card" | "apple_pay" | "google_pay" | "wallet";
        return_url?: string;
        locale?: "en" | "ar";
        recurring_consent?: boolean;
        test_outcome?: "succeeded" | "failed";
      },
      opts?: RequestOptions,
    ) => this.request<Checkout & { next_action: { type: string; url: string } | null }>("POST", `/checkouts/${seg(id)}/pay`, input, opts),
  };

  readonly products = {
    list: (opts?: RequestOptions) => this.request<{ object: "list"; data: Json[] }>("GET", "/products", undefined, opts),
    get: (id: string, opts?: RequestOptions) => this.request<Json>("GET", `/products/${seg(id)}`, undefined, opts),
    create: (input: Json, opts?: RequestOptions) => this.request<Json>("POST", "/products", input, opts),
  };

  readonly orders = {
    list: (params: { limit?: number } = {}, opts?: RequestOptions) => this.request<{ object: "list"; data: Json[] }>("GET", `/orders${this.q(params)}`, undefined, opts),
    get: (id: string, opts?: RequestOptions) => this.request<Json>("GET", `/orders/${seg(id)}`, undefined, opts),
  };

  readonly refunds = {
    list: (orderId: string, opts?: RequestOptions) => this.request<{ object: "list"; data: Refund[]; refunded_total: number; remaining: number }>("GET", `/orders/${seg(orderId)}/refunds`, undefined, opts),
    create: (orderId: string, input: { amount: number; reason: string }, opts?: RequestOptions) =>
      this.request<Refund & { refunded_total: number; remaining: number }>("POST", `/orders/${seg(orderId)}/refunds`, input, opts),
  };

  readonly subscriptions = {
    list: (params: { status?: string; customer_id?: string; limit?: number; starting_after?: string } = {}, opts?: RequestOptions) =>
      this.request<{ object: "list"; data: Json[]; has_more: boolean; next_cursor?: string | null }>("GET", `/subscriptions${this.q(params)}`, undefined, opts),
    get: (id: string, opts?: RequestOptions) => this.request<Json>("GET", `/subscriptions/${seg(id)}`, undefined, opts),
    cancel: (id: string, input: { at_period_end?: boolean; when?: "period_end" | "now" } = {}, opts?: RequestOptions) =>
      this.request<Json>("POST", `/subscriptions/${seg(id)}/cancel`, { at_period_end: input.at_period_end ?? input.when !== "now" }, opts),
    resume: (id: string, opts?: RequestOptions) => this.request<Json>("POST", `/subscriptions/${seg(id)}/resume`, {}, opts),
    changePreview: (id: string, input: { price_id?: string; quantity?: number }, opts?: RequestOptions) => this.request<Json>("POST", `/subscriptions/${seg(id)}/change-preview`, input, opts),
    change: (id: string, input: { price_id?: string; quantity?: number; success_url?: string }, opts?: RequestOptions) => this.request<Json>("POST", `/subscriptions/${seg(id)}/change`, input, opts),
    pause: (id: string, input: { resumes_at?: string | null } = {}, opts?: RequestOptions) => this.request<Json>("POST", `/subscriptions/${seg(id)}/pause`, input, opts),
    unpause: (id: string, opts?: RequestOptions) => this.request<Json>("POST", `/subscriptions/${seg(id)}/unpause`, {}, opts),
    invoices: (id: string, opts?: RequestOptions) => this.request<{ object: "list"; data: Json[] }>("GET", `/subscriptions/${seg(id)}/invoices`, undefined, opts),
    seats: (id: string, params: { assignee?: string } = {}, opts?: RequestOptions) =>
      this.request<SeatList>("GET", `/subscriptions/${seg(id)}/seats${this.q(params)}`, undefined, opts),
    assignSeat: (id: string, input: { assignee: string }, opts?: RequestOptions) => this.request<Seat>("POST", `/subscriptions/${seg(id)}/seats`, input, opts),
    releaseSeat: (id: string, seatId: string, opts?: RequestOptions) => this.request<Seat>("DELETE", `/subscriptions/${seg(id)}/seats/${seg(seatId)}`, undefined, opts),
    paymentMethodUpdateSession: (id: string, input: { success_url?: string } = {}, opts?: RequestOptions) =>
      this.request<{ object: "payment_method_update_session"; checkout_id: string; url: string }>("POST", `/subscriptions/${seg(id)}/payment-method-update-session`, input, opts),
  };

  readonly invoices = {
    get: (id: string, opts?: RequestOptions) => this.request<Json>("GET", `/invoices/${seg(id)}`, undefined, opts),
  };

  readonly customers = {
    /** Create the customer for your user or organization id, or return the one that has it. Safe to call on every sign-in. */
    create: (input: { external_reference: string; email: string; name?: string | null }, opts?: RequestOptions) =>
      this.request<Customer & { created: boolean; linked: boolean }>("POST", "/customers", input, opts),
    get: (customerIdOrReference: string, opts?: RequestOptions) => this.request<Customer>("GET", `/customers/${seg(customerIdOrReference)}`, undefined, opts),
    update: (customerIdOrReference: string, input: { email?: string; name?: string | null }, opts?: RequestOptions) =>
      this.request<Customer>("POST", `/customers/${seg(customerIdOrReference)}`, input, opts),
    /**
     * Deletes the customer by anonymizing its email, name and external reference.
     * Orders and invoices are kept. Cancel live subscriptions first: the API
     * answers 409 `customer_has_live_subscriptions` until you do. Safe to repeat.
     */
    delete: (customerIdOrReference: string, opts?: RequestOptions) => this.request<Customer & { deleted: true }>("DELETE", `/customers/${seg(customerIdOrReference)}`, undefined, opts),
  };

  readonly customerPortal = {
    createSession: (input: { customer_id: string; return_url?: string }, opts?: RequestOptions) => this.request<{ object: "customer_portal_session"; url: string; expires_at: string }>("POST", "/customer-portal-sessions", input, opts),
  };

  readonly coupons = {
    list: (opts?: RequestOptions) => this.request<{ object: "list"; data: Json[] }>("GET", "/coupons", undefined, opts),
    create: (input: Json, opts?: RequestOptions) => this.request<Json>("POST", "/coupons", input, opts),
  };

  readonly usage = {
    meters: (opts?: RequestOptions) => this.request<{ object: "list"; data: Json[] }>("GET", "/meters", undefined, opts),
    createMeter: (input: { key: string; name: string; aggregation?: "sum" | "count" | "max"; unit_label?: string }, opts?: RequestOptions) => this.request<Json>("POST", "/meters", input, opts),
    record: (events: { meter: string; event_id: string; customer_id: string; quantity: number; timestamp?: string }[], opts?: RequestOptions) => this.request<Json>("POST", "/meter-events", { events }, opts),
  };

  readonly credits = {
    get: (customerId: string, opts?: RequestOptions) => this.request<Json>("GET", `/customers/${seg(customerId)}/credits`, undefined, opts),
    grant: (customerId: string, input: { amount: number; reason: string; expires_at?: string }, opts?: RequestOptions) => this.request<Json>("POST", `/customers/${seg(customerId)}/credits`, input, opts),
  };

  readonly events = {
    list: (params: { type?: string; limit?: number; starting_after?: string } = {}, opts?: RequestOptions) =>
      this.request<{ object: "list"; data: ManteqEvent[]; has_more: boolean; next_cursor: string | null }>("GET", `/events${this.q(params)}`, undefined, opts),
    get: (id: string, opts?: RequestOptions) => this.request<ManteqEvent & { deliveries: Json[] }>("GET", `/events/${seg(id)}`, undefined, opts),
    redeliver: (id: string, input: { endpoint_id?: string } = {}, opts?: RequestOptions) =>
      this.request<{ object: "event_redelivery"; event_id: string; deliveries: { id: string; endpoint_id: string; queued: boolean }[] }>("POST", `/events/${seg(id)}/redeliver`, input, opts),
    catalog: (opts?: RequestOptions) => this.request<Json>("GET", "/events/schema", undefined, opts),
  };

  readonly embedOrigins = {
    list: (opts?: RequestOptions) => this.request<{ object: "list"; data: Json[] }>("GET", "/embed/origins", undefined, opts),
    create: (input: { origin: string }, opts?: RequestOptions) => this.request<Json>("POST", "/embed/origins", input, opts),
    verify: (id: string, opts?: RequestOptions) => this.request<Json>("POST", `/embed/origins/${seg(id)}/verify`, {}, opts),
    revoke: (id: string, opts?: RequestOptions) => this.request<Json>("POST", `/embed/origins/${seg(id)}/revoke`, {}, opts),
  };

  readonly licenses = {
    list: (params: { customer_id?: string; limit?: number; starting_after?: string } = {}, opts?: RequestOptions) => this.request<{ object: "list"; data: Json[]; has_more: boolean }>("GET", `/licenses${this.q(params)}`, undefined, opts),
    get: (id: string, opts?: RequestOptions) => this.request<Json>("GET", `/licenses/${seg(id)}`, undefined, opts),
    revoke: (id: string, input: { reason: string }, opts?: RequestOptions) => this.request<Json>("POST", `/licenses/${seg(id)}/revoke`, input, opts),
    restore: (id: string, opts?: RequestOptions) => this.request<Json>("POST", `/licenses/${seg(id)}/restore`, {}, opts),
    validate: (input: { key: string; instance_id?: string }, opts?: RequestOptions) => this.request<{ object: "license_validation"; valid: boolean; code: string | null; license: Json | null }>("POST", "/licenses/validate", input, opts),
    activate: (input: { key: string; instance_id: string; label?: string }, opts?: RequestOptions) => this.request<Json>("POST", "/licenses/activate", input, opts),
    deactivate: (input: { key: string; instance_id: string }, opts?: RequestOptions) => this.request<Json>("POST", "/licenses/deactivate", input, opts),
  };

  readonly unitCredits = {
    get: (customerId: string, opts?: RequestOptions) => this.request<Json>("GET", `/customers/${seg(customerId)}/unit-credits`, undefined, opts),
    grant: (customerId: string, input: { meter: string; quantity: number; reason: string; expires_at?: string }, opts?: RequestOptions) =>
      this.request<Json>("POST", `/customers/${seg(customerId)}/unit-credits`, input, opts),
  };

  readonly pricingTables = {
    get: (id: string, opts?: RequestOptions) => this.request<Json>("GET", `/pricing-tables/${seg(id)}`, undefined, opts),
  };

  readonly features = {
    list: (opts?: RequestOptions) => this.request<{ object: "list"; data: Json[] }>("GET", "/features", undefined, opts),
    create: (input: { key: string; name: string; description?: string; type?: "boolean" | "limit" }, opts?: RequestOptions) => this.request<Json>("POST", "/features", input, opts),
  };

  readonly entitlements = {
    check: (input: { customer_id?: string; customer_reference?: string; feature: string }, opts?: RequestOptions) => this.request<EntitlementCheckResult>("POST", "/entitlements/check", input, opts),
    checkBatch: (input: { customer_id?: string; customer_reference?: string; features: string[] }, opts?: RequestOptions) =>
      this.request<{ object: "entitlement_check_batch"; customer_id: string | null; customer_reference: string | null; evaluated_at: string; results: Omit<EntitlementCheckResult, "object" | "customer_id" | "customer_reference" | "evaluated_at">[] }>("POST", "/entitlements/check", input, opts),
    forCustomer: (customerIdOrReference: string, opts?: RequestOptions) =>
      this.request<{ object: "customer_entitlements"; customer_id: string | null; customer_reference: string | null; evaluated_at: string; data: Omit<EntitlementCheckResult, "object" | "customer_id" | "customer_reference" | "evaluated_at">[] }>("GET", `/customers/${seg(customerIdOrReference)}/entitlements`, undefined, opts),
    grantOverride: (input: { customer_id?: string; customer_reference?: string; feature: string; allowed: boolean; limit?: number | null; expires_at?: string | null; reason: string }, opts?: RequestOptions) => this.request<Json>("POST", "/entitlements/overrides", input, opts),
  };

  readonly organizations = {
    list: (params: { limit?: number; starting_after?: string } = {}, opts?: RequestOptions) => this.request<{ object: "list"; data: ChildOrganization[]; has_more: boolean; next_cursor: string | null }>("GET", `/organizations${this.q(params)}`, undefined, opts),
    get: (id: string, opts?: RequestOptions) => this.request<ChildOrganization>("GET", `/organizations/${seg(id)}`, undefined, opts),
    create: (input: { name: string; type?: "individual" | "business"; external_reference?: string; representative_email: string; requested_permissions?: string[] }, opts?: RequestOptions) => this.request<ChildOrganization>("POST", "/organizations", input, opts),
    resendClaimLink: (id: string, input: { representative_email?: string } = {}, opts?: RequestOptions) => this.request<{ object: "claim_link"; sent: boolean }>("POST", `/organizations/${seg(id)}/claim-link`, input, opts),
  };

  readonly verification = {
    get: (opts?: RequestOptions) => this.request<{ object: "verification"; status: string; requirements: { code: string; status: string; missing_fields?: string[]; remedy?: string }[] }>("GET", "/verification", undefined, opts),
  };

  readonly businessProfile = {
    prepare: (input: { legal_name: string; phone: string; address_line: string; city: string; tax_id?: string }, opts?: RequestOptions) => this.request<{ object: "business_profile"; status: "saved" }>("POST", "/verification/profile", input, opts),
  };

  readonly onboardingSessions = {
    create: (input: { sections?: ("verification" | "payout_account" | "payout_preferences")[]; return_url?: string } = {}, opts?: RequestOptions) =>
      this.request<{ id: string; object: "onboarding_session"; url: string; embeddable_from: string | null; expires_at: string }>("POST", "/onboarding-sessions", input, opts),
  };

  readonly payouts = {
    get: (opts?: RequestOptions) => this.request<Json>("GET", "/payouts", undefined, opts),
    account: (opts?: RequestOptions) => this.request<Json>("GET", "/payout-account", undefined, opts),
  };

  readonly legal = {
    get: (opts?: RequestOptions) => this.request<{ object: "legal_catalog"; documents: { slug: string; version: string; status: string; url: string }[] }>("GET", "/legal", undefined, opts),
  };

  readonly versions = {
    get: (opts?: RequestOptions) => this.request<Json>("GET", "/versions", undefined, opts),
  };
}

export function verifyWebhook(input: WebhookSignatureInput): boolean {
  const signed = signedWebhook(input);
  if (!signed) return false;
  const key = Buffer.from(signed.secret, "base64"); // nosemgrep -- not a secret (a name, a key derived at runtime, or the local preview's dummy value)
  if (!key.length) return false;
  const expected = Buffer.from(createHmac("sha256", key).update(signed.message).digest("base64"));
  return signed.signatures.some((signature) => {
    const got = Buffer.from(signature);
    return got.length === expected.length && timingSafeEqual(got, expected);
  });
}

export function verifyWebhookSignature(rawBody: string, headers: Parameters<typeof verifyWebhook>[0]["headers"], secret: string, toleranceSeconds = 300): boolean {
  return verifyWebhook({ rawBody, headers, secret, toleranceSeconds });
}
