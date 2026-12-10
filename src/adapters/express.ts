import { handleWebhook, type WebhookHandlerOptions } from "../webhooks.js";

type ExpressRequest = { body: unknown; headers: Record<string, string | string[] | undefined> };
type ExpressResponse = { status(code: number): ExpressResponse; type(t: string): ExpressResponse; send(body: string): unknown };

export function webhookHandler(opts: WebhookHandlerOptions) {
  return async (req: ExpressRequest, res: ExpressResponse) => {
    if (!(req.body instanceof Uint8Array) && typeof req.body !== "string") {
      res.status(500).type("text/plain").send("Mount express.raw({ type: \"application/json\" }) before this handler.");
      return;
    }
    const raw = typeof req.body === "string" ? req.body : Buffer.from(req.body).toString("utf8");
    const r = await handleWebhook(raw, req.headers, opts);
    res.status(r.status).type("text/plain").send(r.body);
  };
}
