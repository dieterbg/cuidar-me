// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_TWILIO_BODY_BYTES, getBackgroundQueueUrl, readTwilioForm } from '@/lib/twilio-webhook-input';
import twilio from 'twilio';

function request(body: BodyInit, headers: HeadersInit = { 'content-type': 'application/x-www-form-urlencoded' }) {
    return new Request('https://app.example.test/api/whatsapp', { method: 'POST', body, headers });
}

describe('Bounded Twilio form input', () => {
    it('preserves decoded strings used by signature validation, including unknown fields', async () => {
        const values = { Body: 'Ol\u00e1 + a\u00e7\u00e3o & 20%', From: 'whatsapp:+5511999999999', FutureField: 'a=b' };
        expect(await readTwilioForm(request(new URLSearchParams(values)))).toEqual(values);
    });

    it('remains compatible with real Twilio signature generation and validation', async () => {
        const values = { Body: 'Ol\u00e1 + 20%', From: 'whatsapp:+5511999999999', MessageSid: 'SMsynthetic' };
        const url = 'https://app.example.test/api/whatsapp?synthetic=1';
        const secret = 'synthetic-test-token';
        const signature = twilio.getExpectedTwilioSignature(secret, url, values);
        const parsed = await readTwilioForm(request(new URLSearchParams(values)));
        expect(twilio.validateRequest(secret, signature, url, parsed)).toBe(true);
        expect(twilio.validateRequest(secret, signature, url, { ...parsed, Body: 'changed' })).toBe(false);
    });

    it('accepts text-only multipart forms', async () => {
        const form = new FormData();
        form.set('MessageSid', 'SMtest');
        form.set('Body', 'Hello');
        expect(await readTwilioForm(request(form, {}))).toEqual({ MessageSid: 'SMtest', Body: 'Hello' });
    });

    it('rejects file uploads instead of coercing them to signed strings', async () => {
        const form = new FormData();
        form.set('Body', new Blob(['payload']), 'payload.txt');
        await expect(readTwilioForm(request(form, {}))).rejects.toMatchObject({ status: 400 });
    });

    it.each([
        ['application/json', undefined],
        ['text/plain', undefined],
        ['application/x-www-form-urlencoded', 'gzip'],
    ])('rejects unsupported content or encoding: %s / %s', async (type, encoding) => {
        const headers: Record<string, string> = { 'content-type': type! };
        if (encoding) headers['content-encoding'] = encoding;
        await expect(readTwilioForm(request('Body=test', headers))).rejects.toMatchObject({ status: 415 });
    });

    it('rejects malformed multipart data', async () => {
        await expect(readTwilioForm(request('not multipart', { 'content-type': 'multipart/form-data' })))
            .rejects.toMatchObject({ status: 400 });
    });

    it('rejects excessive declared length before reading the body', async () => {
        const req = request('Body=test', {
            'content-type': 'application/x-www-form-urlencoded',
            'content-length': String(MAX_TWILIO_BODY_BYTES + 1),
        });
        const getReader = vi.spyOn(req.body!, 'getReader');
        await expect(readTwilioForm(req)).rejects.toMatchObject({ status: 413 });
        expect(getReader).not.toHaveBeenCalled();
    });

    it.each([undefined, '1'])('counts streamed bytes without trusting Content-Length %s', async (length) => {
        const cancel = vi.fn();
        const body = new ReadableStream<Uint8Array>({
            start(controller) {
                controller.enqueue(new Uint8Array(MAX_TWILIO_BODY_BYTES));
                controller.enqueue(new Uint8Array(1));
            },
            cancel,
        });
        const headers: Record<string, string> = { 'content-type': 'application/x-www-form-urlencoded' };
        if (length) headers['content-length'] = length;
        const req = new Request('https://app.example.test/api/whatsapp', {
            method: 'POST', body, headers, duplex: 'half',
        } as RequestInit);
        await expect(readTwilioForm(req)).rejects.toMatchObject({ status: 413 });
        expect(cancel).toHaveBeenCalledOnce();
    });

    it('limits bytes, not characters, for non-ASCII input', async () => {
        await expect(readTwilioForm(request('Body=' + '\u00e9'.repeat(MAX_TWILIO_BODY_BYTES / 2))))
            .rejects.toMatchObject({ status: 413 });
    });

    it('accepts exactly the byte limit', async () => {
        const body = 'Body=' + 'a'.repeat(MAX_TWILIO_BODY_BYTES - 5);
        expect((await readTwilioForm(request(body))).Body).toHaveLength(MAX_TWILIO_BODY_BYTES - 5);
    });

    it('rejects excessive field counts', async () => {
        const form = new URLSearchParams(Array.from({ length: 129 }, (_, i) => [`field${i}`, 'x']));
        await expect(readTwilioForm(request(form))).rejects.toMatchObject({ status: 413 });
    });

    it.each(['Body=one&Body=two', '=empty', 'a'.repeat(257) + '=long'])('rejects ambiguous or invalid field names', async body => {
        await expect(readTwilioForm(request(body))).rejects.toMatchObject({ status: 400 });
    });

    it('stores special property names without changing the object prototype', async () => {
        const body = await readTwilioForm(request('__proto__=safe&constructor=value'));
        expect(Object.getPrototypeOf(body)).toBeNull();
        expect(body.__proto__).toBe('safe');
        expect(body.constructor).toBe('value');
    });

    it('fails closed on interrupted streams', async () => {
        const body = new ReadableStream({ start(controller) { controller.error(new Error('disconnected')); } });
        const req = new Request('https://app.example.test', {
            method: 'POST', body, headers: { 'content-type': 'application/x-www-form-urlencoded' }, duplex: 'half',
        } as RequestInit);
        await expect(readTwilioForm(req)).rejects.toMatchObject({ status: 400 });
    });
});

describe('Trusted background queue destination', () => {
    beforeEach(() => {
        for (const key of ['NEXT_PUBLIC_APP_URL', 'NEXT_PUBLIC_SITE_URL', 'VERCEL_PROJECT_PRODUCTION_URL', 'VERCEL_URL', 'VERCEL', 'VERCEL_ENV']) {
            vi.stubEnv(key, undefined);
        }
        vi.stubEnv('NODE_ENV', 'production');
    });
    afterEach(() => vi.unstubAllEnvs());

    it('uses only the configured origin and strips paths, queries and fragments', () => {
        vi.stubEnv('NEXT_PUBLIC_APP_URL', 'https://app.example.test/base?token=not-a-secret#fragment');
        vi.stubEnv('NEXT_PUBLIC_SITE_URL', 'https://other.example.test');
        expect(getBackgroundQueueUrl()).toBe('https://app.example.test/api/process-queue');
    });

    it.each(['NEXT_PUBLIC_SITE_URL', 'VERCEL_PROJECT_PRODUCTION_URL', 'VERCEL_URL'])('supports the trusted %s fallback', key => {
        vi.stubEnv(key, 'app.example.test');
        if (key === 'VERCEL_PROJECT_PRODUCTION_URL') vi.stubEnv('VERCEL_ENV', 'production');
        expect(getBackgroundQueueUrl()).toBe('https://app.example.test/api/process-queue');
    });

    it('fails closed when no canonical URL is configured', () => {
        expect(() => getBackgroundQueueUrl()).toThrow('not configured');
    });

    it('keeps a preview worker on its own deployment when no explicit app URL exists', () => {
        vi.stubEnv('VERCEL_ENV', 'preview');
        vi.stubEnv('VERCEL_URL', 'preview.example.test');
        vi.stubEnv('VERCEL_PROJECT_PRODUCTION_URL', 'production.example.test');
        expect(getBackgroundQueueUrl()).toBe('https://preview.example.test/api/process-queue');
    });

    it('fails closed rather than falling back from Preview to the production worker', () => {
        vi.stubEnv('VERCEL_ENV', 'preview');
        vi.stubEnv('VERCEL_PROJECT_PRODUCTION_URL', 'production.example.test');
        expect(() => getBackgroundQueueUrl()).toThrow('not configured');
    });

    it.each(['http://app.example.test', 'http://localhost:9002', 'ftp://app.example.test', 'https://user:password@app.example.test'])('rejects an insecure configured destination: %s', url => {
        vi.stubEnv('NEXT_PUBLIC_APP_URL', url);
        expect(() => getBackgroundQueueUrl()).toThrow();
    });

    it('allows HTTP only for explicitly local development', () => {
        vi.stubEnv('NODE_ENV', 'development');
        vi.stubEnv('NEXT_PUBLIC_APP_URL', 'http://localhost:9002');
        expect(getBackgroundQueueUrl()).toBe('http://localhost:9002/api/process-queue');
        vi.stubEnv('VERCEL_ENV', 'preview');
        expect(() => getBackgroundQueueUrl()).toThrow();
    });
});
