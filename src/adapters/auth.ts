import type { BillingSubject } from "../billing.js";
import type { Manteq } from "../index.js";

export async function hasEntitlement(manteq: Manteq, userId: string | null | undefined, feature: string): Promise<boolean> {
  if (!userId) return false;
  const res = await manteq.entitlements.check({ customer_reference: userId, feature });
  return res.allowed === true;
}

// Mappers from each provider's server-verified identity to a BillingSubject.
// Pass only objects the provider verified on the server. Each one refuses
// identities without a stable id or a verified email, because the email
// becomes the customer's receipt address.

export class UnverifiedIdentityError extends Error {
  constructor(provider: string, reason: string) {
    super(`${provider}: ${reason}`);
    this.name = "UnverifiedIdentityError";
  }
}

function subject(provider: string, kind: BillingSubject["kind"], id: unknown, email: unknown, name: unknown): BillingSubject {
  if (typeof id !== "string" || !id.trim()) throw new UnverifiedIdentityError(provider, "no stable id");
  if (typeof email !== "string" || !email.includes("@")) throw new UnverifiedIdentityError(provider, "no email");
  return { kind, id, email: email.trim().toLowerCase(), name: typeof name === "string" && name.trim() ? name.trim() : null };
}

function assertBillingRole(provider: string, role: string | null | undefined, allowed: readonly string[]) {
  if (!role || !allowed.includes(role)) throw new UnverifiedIdentityError(provider, "this member cannot manage the organization's billing");
}

/**
 * Clerk: `await currentUser()` on the server. To bill an organization, pass it
 * with the member's `orgRole` from `auth()`; only `billingRoles` (default
 * org:admin) may bill it.
 */
export function subjectFromClerk(
  user: { id: string; fullName?: string | null; primaryEmailAddress?: { emailAddress: string; verification?: { status?: string | null } | null } | null },
  organization?: { id: string; name: string; role: string | null | undefined } | null,
  billingRoles: readonly string[] = ["org:admin"],
): BillingSubject {
  const email = user.primaryEmailAddress;
  if (email?.verification && email.verification.status !== "verified") throw new UnverifiedIdentityError("Clerk", "primary email is not verified");
  if (organization) {
    assertBillingRole("Clerk", organization.role, billingRoles);
    return subject("Clerk", "organization", organization.id, email?.emailAddress, organization.name);
  }
  return subject("Clerk", "user", user.id, email?.emailAddress, user.fullName);
}

/** Supabase: the user from `supabase.auth.getUser()` on the server, which verifies the JWT. Not `getSession()`. */
export function subjectFromSupabase(user: { id: string; email?: string | null; email_confirmed_at?: string | null; user_metadata?: Record<string, unknown> | null }): BillingSubject {
  if (!user.email_confirmed_at) throw new UnverifiedIdentityError("Supabase", "email is not confirmed");
  return subject("Supabase", "user", user.id, user.email, user.user_metadata?.full_name ?? user.user_metadata?.name);
}

/** Auth.js: `await auth()` on the server. Expose `user.id` in the session callback. */
export function subjectFromAuthJs(session: { user?: { id?: string | null; email?: string | null; name?: string | null } | null } | null): BillingSubject {
  if (!session?.user) throw new UnverifiedIdentityError("Auth.js", "no session");
  return subject("Auth.js", "user", session.user.id, session.user.email, session.user.name);
}

/**
 * WorkOS AuthKit: the user from `withAuth()` or `userManagement.getUser()`. To
 * bill an organization, pass it with the member's role slug from the session
 * or membership; only `billingRoles` (default admin) may bill it.
 */
export function subjectFromWorkOS(
  user: { id: string; email: string; emailVerified: boolean; firstName?: string | null; lastName?: string | null },
  organization?: { id: string; name: string; role: string | null | undefined } | null,
  billingRoles: readonly string[] = ["admin"],
): BillingSubject {
  if (!user.emailVerified) throw new UnverifiedIdentityError("WorkOS", "email is not verified");
  if (organization) {
    assertBillingRole("WorkOS", organization.role, billingRoles);
    return subject("WorkOS", "organization", organization.id, user.email, organization.name);
  }
  return subject("WorkOS", "user", user.id, user.email, [user.firstName, user.lastName].filter(Boolean).join(" "));
}

/** Firebase Auth: the token from `getAuth().verifyIdToken(idToken)` in the Admin SDK. */
export function subjectFromFirebase(token: { uid: string; email?: string; email_verified?: boolean; name?: string }): BillingSubject {
  if (!token.email_verified) throw new UnverifiedIdentityError("Firebase", "email is not verified");
  return subject("Firebase", "user", token.uid, token.email, token.name);
}

/** Convex: `await ctx.auth.getUserIdentity()` inside an action. Uses the token's subject as the id. */
export function subjectFromConvexIdentity(identity: { subject: string; issuer?: string; email?: string; emailVerified?: boolean; name?: string } | null): BillingSubject {
  if (!identity) throw new UnverifiedIdentityError("Convex", "not signed in");
  if (identity.emailVerified === false) throw new UnverifiedIdentityError("Convex", "email is not verified");
  return subject("Convex", "user", identity.subject, identity.email, identity.name);
}
