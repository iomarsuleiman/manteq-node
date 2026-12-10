import { handleWebhook, type WebhookHandlerOptions } from "../webhooks.js";

type FastifyRequest = { body: unknown; rawBody?: string | Uint8Array; headers: Record<string, string | string[] | undefined> };
type FastifyReply = { code(status: number): FastifyReply; type(t: string): FastifyReply; send(body: string): unknown };

export function webhookHandler(opts: WebhookHandlerOptions) {
  return async (request: FastifyRequest, reply: FastifyReply) => {
    const source = request.rawBody ?? request.body;
    if (typeof source !== "string" && !(source instanceof Uint8Array)) {
      return reply.code(500).type("text/plain").send("Keep the raw body: parse application/json as a string or use fastify-raw-body.");
    }
    const raw = typeof source === "string" ? source : Buffer.from(source).toString("utf8");
    const r = await handleWebhook(raw, request.headers, opts);
    return reply.code(r.status).type("text/plain").send(r.body);
  };
}
