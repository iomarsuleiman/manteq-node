import { createHmac, timingSafeEqual } from "node:crypto";

import type { Billing, BillingSubject } from "../billing.js";
import { verifyWebhook } from "../index.js";
import { readBoundedText } from "./fetch.js";

// Keeps Manteq customers and seats in step with auth provider events. Each
// handler verifies the provider's own signature before acting, returns a
// fetch Response (Next.js route handlers, Hono, Workers, Supabase Edge
// Functions), and answers 500 when Manteq is unreachable so the provider
// retries the delivery. Every action is idempotent, so retries are safe.

const MAX_BYTES = 1024 * 1024;

type Outcome = { action: string; id?: string };

/** An event that can never be applied, such as a user without a verified email. Acknowledged so the provider stops retrying. */
export class IgnoredEventError extends Error {
  name = "IgnoredEventError";
}

async function run(request: Request, verify: (raw: string, headers: Headers) => boolean, act: (payload: unknown) => Promise<Outcome>): Promise<Response> {
  if (request.method !== "POST") return new Response("method not allowed", { status: 405 });
  const raw = await readBoundedText(request, MAX_BYTES);
  if (raw === null) return new Response("payload too large", { status: 413 });
  if (!verify(raw, request.headers)) return new Response("invalid signature", { status: 401 });
  let payload: unknown;
  try {
    payload = JSON.parse(raw);
  } catch {
    return new Response("invalid json", { status: 400 });
  }
  try {
    return Response.json(await act(payload));
  } catch (err) {
    // Identity problems will not fix themselves on retry; anything else might.
    if (err instanceof IgnoredEventError) return Response.json({ action: "ignored", reason: err.message }, { status: 200 });
    return new Response("handler failed", { status: 500 });
  }
}

function safeEqual(a: string, b: string) {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);
const fullName = (...parts: unknown[]) => parts.map(str).filter(Boolean).join(" ") || null;

// ---- Clerk (webhooks are signed by Svix, which uses the Standard Webhooks scheme)

type ClerkEmail = { id: string; email_address: string; verification?: { status?: string } | null };
type ClerkUser = { id: string; primary_email_address_id?: string | null; email_addresses?: ClerkEmail[]; first_name?: string | null; last_name?: string | null };

export function subjectFromClerkWebhookUser(user: ClerkUser): BillingSubject {
  const primary = user.email_addresses?.find((e) => e.id === user.primary_email_address_id);
  if (!primary || primary.verification?.status !== "verified") throw new IgnoredEventError("Clerk user has no verified primary email");
  return { kind: "user", id: user.id, email: primary.email_address.toLowerCase(), name: fullName(user.first_name, user.last_name) };
}

/**
 * Clerk webhook endpoint. Subscribe to user.created, user.updated,
 * organizationMembership.created and organizationMembership.deleted.
 * Organization customers are created on first checkout, because Clerk
 * organizations have no billing email of their own.
 */
export function clerkWebhookHandler(opts: { secret: string; billing: Billing; toleranceSeconds?: number }) {
  return (request: Request) => run(
    request,
    (raw, h) => verifyWebhook({
      rawBody: raw,
      secret: opts.secret,
      toleranceSeconds: opts.toleranceSeconds,
      headers: { "webhook-id": h.get("svix-id") ?? undefined, "webhook-timestamp": h.get("svix-timestamp") ?? undefined, "webhook-signature": h.get("svix-signature") ?? undefined },
    }),
    async (payload) => {
      const { type, data } = payload as { type: string; data: Record<string, unknown> };
      if (type === "user.created") return { action: "customer_ensured", id: (await opts.billing.ensureCustomer(subjectFromClerkWebhookUser(data as ClerkUser))).id };
      if (type === "user.updated") return { action: "profile_synced", id: (await opts.billing.syncProfile(subjectFromClerkWebhookUser(data as ClerkUser))).id };
      if (type === "organizationMembership.created" || type === "organizationMembership.deleted") {
        const orgId = str((data.organization as { id?: string } | undefined)?.id);
        const userId = str((data.public_user_data as { user_id?: string } | undefined)?.user_id);
        if (!orgId || !userId) throw new IgnoredEventError("membership event without organization or user");
        await opts.billing.syncSeat({ kind: "organization", id: orgId }, userId, type.endsWith("created") ? "add" : "remove");
        return { action: "seat_synced", id: orgId };
      }
      return { action: "ignored" };
    },
  );
}

// ---- WorkOS (WorkOS-Signature: t=<ms>, v1=<hex HMAC-SHA256 of "t.body">)

export function verifyWorkOSSignature(raw: string, header: string | null, secret: string, toleranceSeconds = 180, now = Date.now()) {
  if (!header) return false;
  const parts = Object.fromEntries(header.split(",").map((p) => p.trim().split("=", 2) as [string, string]));
  const t = parts.t;
  const v1 = parts.v1;
  if (!t || !v1 || !/^\d{10,16}$/.test(t)) return false;
  if (Math.abs(now - Number(t)) > toleranceSeconds * 1000) return false;
  return safeEqual(createHmac("sha256", secret).update(`${t}.${raw}`).digest("hex"), v1);
}

type WorkOSUser = { id: string; email: string; email_verified: boolean; first_name?: string | null; last_name?: string | null };

/**
 * WorkOS webhook endpoint. Subscribe to user.created, user.updated,
 * organization_membership.created, organization_membership.updated and
 * organization_membership.deleted.
 */
export function workosWebhookHandler(opts: { secret: string; billing: Billing; toleranceSeconds?: number }) {
  return (request: Request) => run(
    request,
    (raw, h) => verifyWorkOSSignature(raw, h.get("workos-signature"), opts.secret, opts.toleranceSeconds),
    async (payload) => {
      const { event, data } = payload as { event: string; data: Record<string, unknown> };
      if (event === "user.created" || event === "user.updated") {
        const u = data as WorkOSUser;
        if (!u.email_verified) return { action: "ignored" };
        const subject: BillingSubject = { kind: "user", id: u.id, email: u.email.toLowerCase(), name: fullName(u.first_name, u.last_name) };
        const c = event === "user.created" ? await opts.billing.ensureCustomer(subject) : await opts.billing.syncProfile(subject);
        return { action: event === "user.created" ? "customer_ensured" : "profile_synced", id: c.id };
      }
      if (event === "organization_membership.created" || event === "organization_membership.updated" || event === "organization_membership.deleted") {
        const orgId = str(data.organization_id);
        const userId = str(data.user_id);
        if (!orgId || !userId) throw new IgnoredEventError("membership event without organization or user");
        // Status is active, inactive or pending (an invitation not yet accepted). Only active members hold a seat.
        const active = event !== "organization_membership.deleted" && data.status === "active";
        await opts.billing.syncSeat({ kind: "organization", id: orgId }, userId, active ? "add" : "remove");
        return { action: "seat_synced", id: orgId };
      }
      return { action: "ignored" };
    },
  );
}

// ---- Supabase (Database Webhook on auth.users, authenticated by a shared secret header)

type SupabaseRecord = { id: string; email?: string | null; email_confirmed_at?: string | null; raw_user_meta_data?: Record<string, unknown> | null };

/**
 * Supabase Database Webhook for INSERT and UPDATE on auth.users. Add an HTTP
 * header named `x-manteq-webhook-secret` with the same secret in the webhook
 * settings. A customer is created once the email is confirmed.
 */
export function supabaseAuthWebhookHandler(opts: { secret: string; billing: Billing }) {
  if (opts.secret.length < 24) throw new Error("Use a random secret of at least 24 characters.");
  return (request: Request) => run(
    request,
    (_raw, h) => safeEqual(h.get("x-manteq-webhook-secret") ?? "", opts.secret),
    async (payload) => {
      const { type, schema, table, record } = payload as { type: string; schema: string; table: string; record: SupabaseRecord | null };
      if (schema !== "auth" || table !== "users" || !record || (type !== "INSERT" && type !== "UPDATE")) return { action: "ignored" };
      if (!record.email || !record.email_confirmed_at) return { action: "waiting_for_confirmation" };
      const meta = record.raw_user_meta_data ?? {};
      const subject: BillingSubject = { kind: "user", id: record.id, email: record.email.toLowerCase(), name: str(meta.full_name) ?? str(meta.name) };
      return { action: "profile_synced", id: (await opts.billing.syncProfile(subject)).id };
    },
  );
}

// ---- Auth.js (events) and Firebase (Cloud Functions trigger) run in-process

/**
 * Auth.js `events`: `NextAuth({ events: authJsEvents(billing) })`. Failures are
 * swallowed so sign-in never breaks; the customer is created on first use.
 */
export function authJsEvents(billing: Billing, onError: (err: unknown) => void = () => {}) {
  const sync = async (user: { id?: string | null; email?: string | null; name?: string | null; emailVerified?: Date | null }, create: boolean) => {
    if (!user.id || !user.email) return;
    const subject: BillingSubject = { kind: "user", id: user.id, email: user.email.toLowerCase(), name: user.name ?? null };
    await (create ? billing.ensureCustomer(subject) : billing.syncProfile(subject)).catch(onError);
  };
  return {
    createUser: async ({ user }: { user: { id?: string | null; email?: string | null; name?: string | null } }) => sync(user, true),
    updateUser: async ({ user }: { user: { id?: string | null; email?: string | null; name?: string | null } }) => sync(user, false),
  };
}

/**
 * Firebase: call from a 1st-gen trigger, `auth.user().onCreate(...)` imported
 * from `firebase-functions/v1` (2nd gen has no non-blocking user-created
 * trigger), or from a blocking `beforeUserSignedIn` function in
 * `firebase-functions/identity` with the event's user. Unverified emails are
 * skipped and picked up on first use after verification.
 */
export async function onFirebaseUser(billing: Billing, user: { uid: string; email?: string | null; emailVerified?: boolean; displayName?: string | null }) {
  if (!user.email || !user.emailVerified) return { action: "waiting_for_verification" as const };
  const c = await billing.syncProfile({ kind: "user", id: user.uid, email: user.email.toLowerCase(), name: user.displayName ?? null });
  return { action: "profile_synced" as const, id: c.id };
}
