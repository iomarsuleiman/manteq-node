export type HeaderBag = { get(name: string): string | null } | Record<string, string | string[] | undefined>;

export function webhookHeader(headers: HeaderBag, name: string): string | null {
  if ("get" in headers && typeof headers.get === "function") return headers.get(name);
  const raw = Object.entries(headers).find(([key]) => key.toLowerCase() === name)?.[1];
  return Array.isArray(raw) ? raw[0] ?? null : typeof raw === "string" ? raw : null;
}

export type WebhookSignatureInput = {
  rawBody: string;
  headers: HeaderBag;
  secret: string;
  toleranceSeconds?: number;
  ignoreTimestamp?: boolean;
  now?: number;
};

const MAX_SIGNATURES = 20;

export function signedWebhook(input: WebhookSignatureInput) {
  const id = webhookHeader(input.headers, "webhook-id");
  const timestamp = webhookHeader(input.headers, "webhook-timestamp");
  const signature = webhookHeader(input.headers, "webhook-signature");
  const secret = input.secret.replace(/^whsec_/, "");
  if (!id || !timestamp || !/^\d{1,12}$/.test(timestamp) || !signature || !secret) return null;
  const ts = Number(timestamp);
  if (!Number.isSafeInteger(ts)) return null;
  if (!input.ignoreTimestamp) {
    const tolerance = input.toleranceSeconds ?? 300;
    if (!Number.isSafeInteger(tolerance) || tolerance <= 0) return null;
    const rawNow = input.now ?? Date.now();
    if (typeof rawNow !== "number" || !Number.isFinite(rawNow)) return null;
    const now = Math.floor(rawNow / 1000);
    if (Math.abs(now - ts) > tolerance) return null;
  }
  const signatures = signature
    .split(" ")
    .slice(0, MAX_SIGNATURES)
    .flatMap((part) => {
      const fields = part.split(",");
      return fields.length === 2 && fields[0] === "v1" && fields[1] ? [fields[1]] : [];
    });
  return { id, message: `${id}.${timestamp}.${input.rawBody}`, signatures, secret };
}
