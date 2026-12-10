import { handleWebhook, type WebhookHandlerOptions } from "../webhooks.js";

const MAX_WEBHOOK_BYTES = 1024 * 1024;

export async function readBoundedText(request: Request, maxBytes: number): Promise<string | null> {
  const len = Number(request.headers.get("content-length"));
  if (Number.isFinite(len) && len > maxBytes) return null;
  const reader = request.body?.getReader();
  if (!reader) {
    const text = await request.text();
    return new TextEncoder().encode(text).byteLength <= maxBytes ? text : null;
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      return null;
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

export function webhookHandler(opts: WebhookHandlerOptions) {
  return async (request: Request): Promise<Response> => {
    const rawBody = await readBoundedText(request, MAX_WEBHOOK_BYTES);
    if (rawBody === null) return new Response("payload too large", { status: 413, headers: { "content-type": "text/plain" } });
    const r = await handleWebhook(rawBody, request.headers, opts);
    return new Response(r.body, { status: r.status, headers: { "content-type": "text/plain" } });
  };
}
