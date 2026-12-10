# Manteq TypeScript SDK

Install with `npm install @manteq/sdk`. Use the SDK on the server and keep API keys in environment variables.

```ts
import { Manteq } from "@manteq/sdk";

const manteq = new Manteq({ apiKey: process.env.MANTEQ_API_KEY! });
```

## Idempotency for refunds and financial writes

Every `POST` request sends an `Idempotency-Key` automatically within a single SDK call's internal retries, **but a new process or new SDK invocation generates a fresh key unless you pass your own durable key**. Always persist and pass a caller-owned `idempotencyKey` (for example `refund_${refundRecord.id}` or `credit_${grant.id}`) on `refunds.create`, `credits.grant`, `unitCredits.grant`, and `checkouts.create` so worker crashes or timeout retries never issue a second partial refund or duplicate credit:

```ts
await manteq.refunds.create(
  orderId,
  { amount: 5000, reason: "Customer requested partial refund" },
  { idempotencyKey: `refund:${localRefundId}` },
);
```

## Webhooks & atomic deduplication

Webhook adapters are available as `@manteq/sdk/next`, `@manteq/sdk/fetch`, `@manteq/sdk/hono`, `@manteq/sdk/express`, `@manteq/sdk/fastify` and `@manteq/sdk/convex`. Pass the endpoint's signing secret and verify the raw request body before handling the event.

For exactly-once business effects under concurrent retries, insert `context.webhookId` into a unique-constrained inbox table **inside the same database transaction** as your fulfillment/ledger update (rather than relying on a separate pre-check), and only return `200` after the transaction commits:

```ts
export const POST = webhookHandler({
  secret: process.env.MANTEQ_WEBHOOK_SECRET!,
  onEvent: async (event, { webhookId }) => {
    await db.transaction(async (tx) => {
      const inserted = await tx.insertWebhookInboxIfAbsent(webhookId, event.id);
      if (!inserted) return;
      await tx.applyOrderEvent(event);
    });
  },
});
```

The Convex adapter uses Web Crypto and can run in a standard Convex HTTP action.

## Supabase row-level security

`sql/supabase-manteq-billing.sql` (shipped in this package) creates a `manteq` schema with each user's subscriptions and current entitlements, readable only by that user, and `manteq.has_feature(feature)` for your own policies:

```sql
create policy "exports for subscribers" on public.exports for select to authenticated
  using (manteq.has_feature('exports'));
```

Add `manteq` to the API's exposed schemas, then mount the projection as your Manteq webhook endpoint, for example in an Edge Function:

```ts
import { Manteq } from "@manteq/sdk";
import { supabaseBillingProjection } from "@manteq/sdk/supabase";

Deno.serve(supabaseBillingProjection({
  manteq: new Manteq({ apiKey: Deno.env.get("MANTEQ_API_KEY")! }),
  webhookSecret: Deno.env.get("MANTEQ_WEBHOOK_SECRET")!,
  supabaseUrl: Deno.env.get("SUPABASE_URL")!,
  serviceRoleKey: Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
}));
```

On each verified delivery it reads the customer's state from Manteq and replaces the user's rows in one transaction; an older read never overwrites a newer one. Customers whose external reference is the Supabase user id are projected; organizations are skipped unless you pass `userIdFor`.
