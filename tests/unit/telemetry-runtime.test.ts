// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRequire } from 'node:module';

// Resolve from the actual SDK used by Genkit, not an unrelated test-only dependency.
const require = createRequire(import.meta.url);
const sdkRequire = createRequire(require.resolve('@opentelemetry/sdk-trace-node'));
const { NodeTracerProvider } = sdkRequire('@opentelemetry/sdk-trace-node');
const { JaegerPropagator } = sdkRequire('@opentelemetry/propagator-jaeger');
const { ROOT_CONTEXT, trace, propagation, context, defaultTextMapGetter, defaultTextMapSetter } = sdkRequire('@opentelemetry/api');
const { suppressTracing } = sdkRequire('@opentelemetry/core');
const traceId = '12345678901234567890123456789012';
const spanId = '1234567890123456';
const validHeader = `${traceId}:${spanId}:0:01`;

describe('Patched Jaeger with the installed tracing SDK', () => {
    let provider: InstanceType<typeof NodeTracerProvider> | undefined;
    afterEach(async () => {
        if (provider) await provider.shutdown();
        provider = undefined;
        trace.disable();
        propagation.disable();
        context.disable();
        vi.unstubAllEnvs();
    });

    it('loads the scoped patched propagator while keeping the existing SDK and shared API', () => {
        expect(sdkRequire('@opentelemetry/propagator-jaeger/package.json').version).toBe('2.9.0');
        expect(sdkRequire('@opentelemetry/sdk-trace-node/package.json').version).toBe('1.25.1');
        const propagatorRequire = createRequire(sdkRequire.resolve('@opentelemetry/propagator-jaeger'));
        expect(propagatorRequire.resolve('@opentelemetry/api')).toBe(sdkRequire.resolve('@opentelemetry/api'));
    });

    it('round-trips the old SDK span context and baggage through the new propagator', () => {
        const propagator = new JaegerPropagator();
        const spanContext = { traceId, spanId, traceFlags: 1 };
        const ctx = propagation.setBaggage(trace.setSpanContext(ROOT_CONTEXT, spanContext),
            propagation.createBaggage({ synthetic: { value: 'space / percent %' } }));
        const carrier: Record<string, string> = {};
        propagator.inject(ctx, carrier, defaultTextMapSetter);
        expect(carrier['uber-trace-id']).toBe(validHeader);
        const extracted = propagator.extract(ROOT_CONTEXT, carrier, defaultTextMapGetter);
        expect(trace.getSpanContext(extracted)).toMatchObject({ ...spanContext, isRemote: true });
        expect(propagation.getBaggage(extracted)?.getEntry('synthetic')?.value).toBe('space / percent %');
    });

    it.each(['%', '%GG', '%E0%A4%A'])('drops malformed percent encoding without throwing: %s', malformed => {
        const propagator = new JaegerPropagator();
        const extracted = propagator.extract(ROOT_CONTEXT, { 'uber-trace-id': malformed, 'uberctx-bad': malformed }, defaultTextMapGetter);
        expect(trace.getSpanContext(extracted)).toBeUndefined();
        expect(propagation.getBaggage(extracted)?.getEntry('bad')).toBeUndefined();
    });

    it('preserves valid trace context when one baggage item is malformed', () => {
        const extracted = new JaegerPropagator().extract(ROOT_CONTEXT,
            { 'uber-trace-id': validHeader, 'uberctx-bad': '%', 'uberctx-good': 'synthetic' }, defaultTextMapGetter);
        expect(trace.getSpanContext(extracted)?.traceId).toBe(traceId);
        expect(propagation.getBaggage(extracted)?.getEntry('good')?.value).toBe('synthetic');
        expect(propagation.getBaggage(extracted)?.getEntry('bad')).toBeUndefined();
    });

    it('honors tracing suppression from the existing core library', () => {
        const ctx = suppressTracing(trace.setSpanContext(ROOT_CONTEXT, { traceId, spanId, traceFlags: 1 }));
        const carrier: Record<string, string> = {};
        new JaegerPropagator().inject(ctx, carrier, defaultTextMapSetter);
        expect(carrier).not.toHaveProperty('uber-trace-id');
    });

    it('registers through the actual SDK environment configuration and keeps child spans linked', () => {
        vi.stubEnv('OTEL_PROPAGATORS', 'jaeger');
        vi.stubEnv('OTEL_TRACES_EXPORTER', 'none');
        provider = new NodeTracerProvider();
        provider.register();
        const parent = propagation.extract(ROOT_CONTEXT, { 'uber-trace-id': validHeader, 'uberctx-bad': '%' });
        const child = provider.getTracer('synthetic-security-test').startSpan('local-only', {}, parent);
        expect(child.spanContext().traceId).toBe(traceId);
        child.end();
        expect(() => propagation.extract(ROOT_CONTEXT, { 'uber-trace-id': '%' })).not.toThrow();
    });
});
