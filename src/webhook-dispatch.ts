export type ManteqEvent = { id: string; type: string; created_at?: string; mode?: "test" | "live"; data: Record<string, unknown> };

export type WebhookContext = {
  /** Signed Standard Webhooks delivery ID (`webhook-id`). Persist this in a unique-keyed transactional inbox alongside your business mutation. */
  webhookId: string;
};

export type WebhookHandlerOptions = {
  secret: string;
  onEvent: (event: ManteqEvent, context: WebhookContext) => void | Promise<void>;
  /**
   * Optional fast-path duplicate check. For strict exactly-once business effects under concurrent retries,
   * perform atomic deduplication on `context.webhookId` inside the same database transaction as `onEvent`.
   */
  seen?: (webhookId: string) => boolean | Promise<boolean>;
  toleranceSeconds?: number;
};

export async function dispatchWebhook(rawBody: string, webhookId: string, opts: WebhookHandlerOptions): Promise<{ status: number; body: string }> {
  if (opts.seen && (await opts.seen(webhookId))) return { status: 200, body: "duplicate" };
  let event: ManteqEvent;
  try {
    event = JSON.parse(rawBody) as ManteqEvent;
  } catch {
    return { status: 400, body: "invalid json" };
  }
  try {
    await opts.onEvent(event, { webhookId });
  } catch {
    return { status: 500, body: "handler failed" };
  }
  return { status: 200, body: "ok" };
}
