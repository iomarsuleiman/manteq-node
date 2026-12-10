import { verifyWebhook } from "./index.js";
import { dispatchWebhook, type WebhookHandlerOptions } from "./webhook-dispatch.js";
import { webhookHeader, type HeaderBag } from "./webhook-signature.js";

export type { ManteqEvent, WebhookContext, WebhookHandlerOptions } from "./webhook-dispatch.js";

export async function handleWebhook(rawBody: string, headers: HeaderBag, opts: WebhookHandlerOptions): Promise<{ status: number; body: string }> {
  if (!verifyWebhook({ rawBody, headers, secret: opts.secret, toleranceSeconds: opts.toleranceSeconds })) return { status: 400, body: "invalid signature" };
  return dispatchWebhook(rawBody, webhookHeader(headers, "webhook-id") ?? "", opts);
}
