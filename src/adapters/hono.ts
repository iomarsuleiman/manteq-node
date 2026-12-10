import { webhookHandler as fetchHandler } from "./fetch.js";
import type { WebhookHandlerOptions } from "../webhooks.js";

export function webhookHandler(opts: WebhookHandlerOptions) {
  const handle = fetchHandler(opts);
  return (c: { req: { raw: Request } }) => handle(c.req.raw);
}
