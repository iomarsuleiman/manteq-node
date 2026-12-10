import type { Customer, Manteq } from "./index.js";

/**
 * Who pays: a user or an organization from your auth provider, identified by
 * the provider's stable id. Build one with a mapper from `@manteq/sdk/auth`
 * after the provider has verified the session; never from client input.
 */
export type BillingSubject = {
  kind: "user" | "organization";
  id: string;
  email: string;
  name: string | null;
};

export type BillingOptions = {
  /** Turns a subject into the customer's external reference. Default: the user id, or "org:" + organization id. */
  reference?: (subject: Pick<BillingSubject, "kind" | "id">) => string;
};

export const defaultReference = (s: Pick<BillingSubject, "kind" | "id">) => (s.kind === "organization" ? `org:${s.id}` : s.id);

function assertSubject(s: BillingSubject) {
  if (!s || (s.kind !== "user" && s.kind !== "organization") || !s.id?.trim() || !s.email?.includes("@")) {
    throw new TypeError("A billing subject needs a kind, a provider id and an email.");
  }
}

/**
 * The same identity and billing contract for every auth provider. Each call is
 * idempotent where Manteq allows it, and entitlement checks fail closed.
 */
export function createBilling(manteq: Manteq, options: BillingOptions = {}) {
  const reference = options.reference ?? defaultReference;

  async function ensureCustomer(subject: BillingSubject): Promise<Customer & { created: boolean; linked: boolean }> {
    assertSubject(subject);
    const ref = reference(subject);
    return manteq.customers.create({ external_reference: ref, email: subject.email, name: subject.name }, { idempotencyKey: `customer:${ref}:${subject.email}` });
  }

  return {
    reference,
    ensureCustomer,

    /** Pushes a profile change from the auth provider. Creates the customer if it does not exist yet. */
    async syncProfile(subject: BillingSubject) {
      assertSubject(subject);
      try {
        return await manteq.customers.update(reference(subject), { email: subject.email, name: subject.name });
      } catch (err) {
        if ((err as { status?: number }).status === 404) return ensureCustomer(subject);
        throw err;
      }
    },

    /** Hosted checkout for a price. Grant access from verified webhooks, not from the success redirect. */
    async checkout(subject: BillingSubject, input: { price_id: string; quantity?: number; coupon_code?: string; success_url?: string; metadata?: Record<string, string> }) {
      const customer = await ensureCustomer(subject);
      return manteq.checkouts.create({ ...input, customer_email: customer.email, customer_reference: reference(subject) });
    },

    async portal(subject: BillingSubject, input: { return_url?: string } = {}) {
      const customer = await ensureCustomer(subject);
      return manteq.customerPortal.createSession({ customer_id: customer.id, ...input });
    },

    async subscriptions(subject: BillingSubject, params: { status?: string; limit?: number; starting_after?: string } = {}) {
      const customer = await ensureCustomer(subject);
      return manteq.subscriptions.list({ ...params, customer_id: customer.id });
    },

    async entitlements(subject: Pick<BillingSubject, "kind" | "id">) {
      return manteq.entitlements.forCustomer(reference(subject));
    },

    /** True only when Manteq confirms access. Errors and outages deny. */
    async can(subject: Pick<BillingSubject, "kind" | "id">, feature: string) {
      try {
        return (await manteq.entitlements.check({ customer_reference: reference(subject), feature })).allowed === true;
      } catch {
        return false;
      }
    },

    /** Records usage once per event id. Reuse the same id on retries. */
    async recordUsage(subject: BillingSubject, input: { meter: string; quantity: number; event_id: string; timestamp?: string }) {
      const customer = await ensureCustomer(subject);
      const eventId = `${customer.id}:${input.event_id}`;
      return manteq.usage.record([{ meter: input.meter, event_id: eventId, customer_id: customer.id, quantity: input.quantity, ...(input.timestamp ? { timestamp: input.timestamp } : {}) }], { idempotencyKey: `usage:${eventId}` });
    },

    /**
     * Keeps seats in step with organization membership. Adds or releases the
     * member's seat on each of the organization's live subscriptions that has
     * seats. Safe to repeat: assigning an existing seat or releasing a missing
     * one changes nothing. Pass the provider's member id, not an email.
     */
    async syncSeat(organization: Pick<BillingSubject, "kind" | "id">, member: string, action: "add" | "remove") {
      if (!member.trim()) throw new TypeError("A seat needs the member's provider id.");
      let customer: Customer;
      try {
        customer = await manteq.customers.get(reference(organization));
      } catch (err) {
        if ((err as { status?: number }).status === 404) return { changed: [] as string[], skipped: [] as string[] };
        throw err;
      }
      const subs = await manteq.subscriptions.list({ customer_id: customer.id, limit: 100 });
      const changed: string[] = [];
      const skipped: string[] = [];
      for (const sub of subs.data as { id: string; status?: string }[]) {
        if (!LIVE_STATUSES.has(String(sub.status))) continue;
        const seats = await manteq.subscriptions.seats(sub.id, { assignee: member }).catch((err: { status?: number }) => {
          if (err.status === 400 || err.status === 404 || err.status === 409) return null;
          throw err;
        });
        if (!seats || seats.limit === 0) {
          skipped.push(sub.id);
          continue;
        }
        // The API stores assignees trimmed and lowercased.
        const held = seats.data.filter((seat) => seat.assignee === member.trim().toLowerCase() && seat.released_at === null);
        if (action === "add" && held.length === 0) {
          await manteq.subscriptions.assignSeat(sub.id, { assignee: member }, { idempotencyKey: `seat:${sub.id}:${member}:add` });
          changed.push(sub.id);
        }
        if (action === "remove") {
          for (const seat of held) await manteq.subscriptions.releaseSeat(sub.id, seat.id);
          if (held.length) changed.push(sub.id);
        }
      }
      return { changed, skipped };
    },
  };
}

const LIVE_STATUSES = new Set(["active", "trialing", "past_due"]);

export type Billing = ReturnType<typeof createBilling>;

/** A customer's billing state as read from the API, shaped for a local read model. */
export type BillingState = {
  /** `deleted` is true once the seller deleted the customer: drop your local copy. */
  customer: { id: string; reference: string | null; email: string; name: string | null; deleted: boolean };
  subscriptions: { id: string; status: string; priceId: string | null; quantity: number; currentPeriodEnd: number | null; cancelAtPeriodEnd: boolean }[];
  /** Only the features the customer has now. */
  entitlements: { feature: string; source: string; subscriptionId: string | null; expiresAt: number | null; limit: number | null }[];
};

const isoTime = (v: unknown) => (typeof v === "string" && !Number.isNaN(Date.parse(v)) ? Date.parse(v) : null);
const textOrNull = (v: unknown) => (typeof v === "string" ? v : null);

/**
 * Reads a customer's subscriptions and current entitlements. Use it to refresh
 * a local copy when a webhook names the customer, instead of applying event
 * payloads in order: the result is the same however deliveries arrive.
 */
export async function readBillingState(manteq: Manteq, customerIdOrReference: string): Promise<BillingState> {
  const customer = await manteq.customers.get(customerIdOrReference);
  const ref = { id: customer.id, reference: textOrNull(customer.external_reference), email: customer.email, name: textOrNull(customer.name), deleted: customer.deleted === true };
  if (ref.deleted) return { customer: ref, subscriptions: [], entitlements: [] };
  const [subs, ents] = await Promise.all([manteq.subscriptions.list({ customer_id: customer.id, limit: 100 }), manteq.entitlements.forCustomer(customer.id)]);
  return {
    customer: ref,
    subscriptions: (subs.data as Record<string, unknown>[]).map((s) => ({
      id: String(s.id), status: String(s.status), priceId: textOrNull(s.price_id), quantity: typeof s.quantity === "number" ? s.quantity : 1,
      currentPeriodEnd: isoTime(s.current_period_end), cancelAtPeriodEnd: s.cancel_at_period_end === true,
    })),
    entitlements: (ents.data as Record<string, unknown>[]).filter((e) => e.allowed === true).map((e) => ({
      feature: String(e.feature), source: String(e.source ?? "unknown"), subscriptionId: textOrNull(e.subscription_id), expiresAt: isoTime(e.expires_at), limit: typeof e.limit === "number" ? e.limit : null,
    })),
  };
}

/** The customer a webhook event is about: named directly, or through its subscription or order. Null when none applies. */
export async function customerForEvent(manteq: Manteq, event: { type: string; data: Record<string, unknown> }): Promise<string | null> {
  const d = event.data;
  const direct = textOrNull(d.customer_id) ?? textOrNull((d.customer as Record<string, unknown> | undefined)?.id) ?? (event.type.startsWith("customer.") ? textOrNull(d.id) : null);
  if (direct) return direct;
  const subscriptionId = textOrNull(d.subscription_id) ?? (event.type.startsWith("subscription.") ? textOrNull(d.id) : null);
  if (subscriptionId) return textOrNull(((await manteq.subscriptions.get(subscriptionId)) as { customer?: { id?: string } | null }).customer?.id);
  const orderId = textOrNull(d.order_id) ?? (event.type.startsWith("order.") ? textOrNull(d.id) : null);
  if (orderId) return textOrNull(((await manteq.orders.get(orderId)) as { customer?: { id?: string } | null }).customer?.id);
  return null;
}
