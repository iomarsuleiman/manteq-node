import { dispatchWebhook, type ManteqEvent, type WebhookContext, type WebhookHandlerOptions } from "../webhook-dispatch.js";
import { signedWebhook, type WebhookSignatureInput } from "../webhook-signature.js";

const MAX_WEBHOOK_BYTES = 1024 * 1024;

async function readBoundedText(request: Request, maxBytes: number): Promise<string | null> {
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

async function verifyWebhook(input: WebhookSignatureInput) {
  const signed = signedWebhook(input);
  if (!signed) return null;
  const decode = (value: string) => Uint8Array.from(atob(value), (char) => char.charCodeAt(0));
  let key: CryptoKey;
  try {
    key = await crypto.subtle.importKey("raw", decode(signed.secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  } catch {
    return null;
  }
  const message = new TextEncoder().encode(signed.message);
  for (const signature of signed.signatures) {
    try {
      if (await crypto.subtle.verify("HMAC", key, decode(signature), message)) return signed.id;
    } catch {
    }
  }
  return null;
}

export function convexWebhookHandler<Ctx>(opts: Omit<WebhookHandlerOptions, "onEvent"> & { onEvent: (ctx: Ctx, event: ManteqEvent, context: WebhookContext) => void | Promise<void> }) {
  return async (ctx: Ctx, request: Request): Promise<Response> => {
    const rawBody = await readBoundedText(request, MAX_WEBHOOK_BYTES);
    if (rawBody === null) return new Response("payload too large", { status: 413 });
    const id = await verifyWebhook({ rawBody, headers: request.headers, secret: opts.secret, toleranceSeconds: opts.toleranceSeconds });
    if (!id) return new Response("invalid signature", { status: 400 });
    const result = await dispatchWebhook(rawBody, id, { ...opts, onEvent: (event, context) => opts.onEvent(ctx, event, context) });
    return new Response(result.body, { status: result.status });
  };
}
