export const MAX_TWILIO_BODY_BYTES = 64 * 1024;
const MAX_FIELDS = 128;

export class WebhookInputError extends Error {
    constructor(public status: 400 | 413 | 415, message: string) {
        super(message);
    }
}

/** Bound bytes before parsing, even when Content-Length is absent or false. */
export async function readTwilioForm(request: Request): Promise<Record<string, string>> {
    const contentType = request.headers.get('content-type') || '';
    const mime = contentType.split(';', 1)[0].trim().toLowerCase();
    if (!['application/x-www-form-urlencoded', 'multipart/form-data'].includes(mime)) {
        throw new WebhookInputError(415, 'Unsupported webhook content type');
    }
    const encoding = request.headers.get('content-encoding');
    if (encoding && encoding.toLowerCase() !== 'identity') {
        throw new WebhookInputError(415, 'Unsupported webhook encoding');
    }
    const length = request.headers.get('content-length');
    if (length !== null && (!/^\d+$/.test(length) || Number(length) > MAX_TWILIO_BODY_BYTES)) {
        throw new WebhookInputError(413, 'Webhook body too large');
    }

    const reader = request.body?.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    if (reader) {
        try {
            while (true) {
                const chunk = await reader.read();
                if (chunk.done) break;
                size += chunk.value.byteLength;
                if (size > MAX_TWILIO_BODY_BYTES) {
                    void reader.cancel().catch(() => undefined);
                    throw new WebhookInputError(413, 'Webhook body too large');
                }
                chunks.push(chunk.value);
            }
        } catch (error) {
            if (error instanceof WebhookInputError) throw error;
            throw new WebhookInputError(400, 'Unable to read webhook body');
        } finally {
            reader.releaseLock();
        }
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }

    let form: FormData;
    try {
        // Parse only the bounded copy; keep the original URL/headers for Twilio's signature.
        form = await new Response(bytes, { headers: { 'content-type': contentType } }).formData();
    } catch {
        throw new WebhookInputError(400, 'Malformed webhook form');
    }
    const body: Record<string, string> = Object.create(null);
    let count = 0;
    for (const [key, value] of form.entries()) {
        if (++count > MAX_FIELDS) throw new WebhookInputError(413, 'Too many webhook fields');
        if (typeof value !== 'string' || !key || key.length > 256 || Object.hasOwn(body, key)) {
            throw new WebhookInputError(400, 'Invalid or duplicate webhook field');
        }
        body[key] = value;
    }
    return body;
}

/** Never send CRON_SECRET to a destination taken from inbound proxy headers. */
export function getBackgroundQueueUrl(): string {
    // Production's URL is also exposed in Preview; never use that fallback there.
    const configured = process.env.NEXT_PUBLIC_APP_URL || process.env.NEXT_PUBLIC_SITE_URL
        || process.env.VERCEL_URL
        || (process.env.VERCEL_ENV === 'production' ? process.env.VERCEL_PROJECT_PRODUCTION_URL : undefined);
    if (!configured) throw new Error('Canonical application URL is not configured');
    const url = new URL(configured.includes('://') ? configured : `https://${configured}`);
    const localDev = process.env.NODE_ENV === 'development' && !process.env.VERCEL
        && !process.env.VERCEL_ENV && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    if (url.username || url.password || (url.protocol !== 'https:' && !(localDev && url.protocol === 'http:'))) {
        throw new Error('Invalid canonical application URL');
    }
    return new URL('/api/process-queue', url.origin).toString();
}
