// Integration tests: how the SDK behaves when its OIDC token suddenly stops being valid
// (token expiry, Keycloak restart with lost sessions, Keycloak downtime) and whether the
// MQTT sink reconnects on its own.
//
// Runs the real SDK (StellaNowSDK + StellaNowMqttSink + OidcMqttAuthStrategy + openid-client + mqtt.js)
// against an in-process fake Keycloak (tests/helpers/fake-keycloak.ts) and a minimal MQTT 5 broker
// (tests/helpers/fake-mqtt-broker.ts). Real timers are used, so the SDK's real backoff applies.
//
// Set SDK_TEST_VERBOSE=1 to stream the SDK log to the console.

import type * as OpenIdClient from 'openid-client';
import { afterEach, describe, expect, test, vi } from 'vitest';

// openid-client refuses plain-HTTP issuers; the fake Keycloak is HTTP-only, so allow it for tests.
vi.mock('openid-client', async (importOriginal) => {
    const actual = await importOriginal<typeof OpenIdClient>();
    return {
        ...actual,
        discovery: (...args: Parameters<typeof actual.discovery>): ReturnType<typeof actual.discovery> => {
            const [server, clientId, metadata, clientAuth, options] = args;
            return actual.discovery(server, clientId, metadata, clientAuth, {
                ...options,
                execute: [...(options?.execute ?? []), actual.allowInsecureRequests],
            });
        },
    };
});

import { createHarness, sleep } from './helpers/sdk-harness.ts';
import type { Harness, HarnessOptions } from './helpers/sdk-harness.ts';
import { EntityType, StellaNowMessageBase } from '../src/index.ts';

interface Ctx extends Harness {
    send: (n: number) => void;
}

let active: Ctx | null = null;

async function setup(opts: HarnessOptions = {}): Promise<Ctx> {
    const h = await createHarness(opts);
    const ctx: Ctx = {
        ...h,
        send: (n) => {
            for (let i = 0; i < n; i++) {
                const before = h.sdk.messagesInQueueCount();
                h.sdk.sendMessage(new StellaNowMessageBase('user_login', [new EntityType('patron', 'p-1')]));
                expect(h.sdk.messagesInQueueCount()).toBe(before + 1);
            }
        },
    };
    active = ctx;
    return ctx;
}

afterEach(async () => {
    const ctx = active;
    active = null;
    if (!ctx) return;
    const stopped = await ctx.shutdown();
    expect(stopped, `sdk.stop() did not finish within 8 s\n--- SDK log ---\n${ctx.logger.dump()}`).toBe(true);
});

const unique = (ids: string[]): number => new Set(ids).size;

describe('SDK reconnection when the OIDC token suddenly becomes invalid', () => {
    test('baseline: connects with a password grant and publishes', async () => {
        const { broker, kc, send, waitFor } = await setup();

        send(3);
        await waitFor(() => unique(broker.receivedMessageIds) === 3, 10_000, '3 messages delivered');

        expect(kc.stats.passwordGrants).toBe(1);
        expect(broker.stats.accepted).toBe(1);
    }, 30_000);

    test('access token expires while connected, broker kicks the client -> SDK refreshes and reconnects', async () => {
        const { broker, kc, events, waitFor } = await setup();
        broker.kickOnTokenExpiry = true;

        kc.expireAllAccessTokens();

        await waitFor(() => broker.stats.kicked === 1, 2_000, 'broker kicks the expired client');
        const ms = await waitFor(
            () => broker.authenticatedClients === 1 && events.connected === 2,
            15_000,
            'SDK reconnects'
        );

        expect(events.disconnected).toBe(1);
        expect(kc.stats.refreshGrants).toBe(1); // reconnected with a refreshed token, not a new login
        expect(kc.stats.passwordGrants).toBe(1);
        expect(ms).toBeLessThan(6_000);
    }, 30_000);

    test('Keycloak restarts and loses sessions -> refresh is rejected, SDK falls back to password login and reconnects', async () => {
        const { broker, kc, events, logger, waitFor } = await setup();
        broker.kickOnTokenExpiry = true;

        await kc.restart({ wipeSessions: true });

        await waitFor(() => broker.stats.kicked === 1, 2_000, 'broker kicks client with inactive token');
        await waitFor(() => broker.authenticatedClients === 1 && events.connected === 2, 15_000, 'SDK reconnects');

        expect(kc.stats.refreshRejected).toBe(1);
        expect(kc.stats.passwordGrants).toBe(2);
        expect(logger.count('Token refresh error')).toBe(1);
    }, 30_000);

    test('Keycloak is down for 8 s during restart -> SDK retries with backoff, reconnects, delivers queued messages', async () => {
        const { broker, kc, events, logger, send, waitFor } = await setup();
        broker.kickOnTokenExpiry = true;

        send(5);
        await waitFor(() => unique(broker.receivedMessageIds) === 5, 10_000, 'first batch delivered');

        const restart = kc.restart({ wipeSessions: true, downtimeMs: 8_000 });
        await waitFor(() => broker.stats.kicked === 1, 2_000, 'broker kicks client');

        send(5); // produced while offline -> must stay queued
        await restart;
        await waitFor(() => broker.authenticatedClients === 1 && events.connected === 2, 40_000, 'SDK reconnects after Keycloak is back');
        await waitFor(() => unique(broker.receivedMessageIds) === 10, 10_000, 'all 10 messages delivered');

        expect(logger.count('Connection attempt')).toBeGreaterThanOrEqual(1); // at least one failed attempt while KC was down
        expect(kc.stats.passwordGrants).toBe(2);
    }, 60_000);

    test('broker rejects CONNECT with CONNACK 0x87 once -> SDK re-authenticates and retries', async () => {
        const { broker, kc, events, waitFor } = await setup();

        broker.connectBehaviors.push('reject');
        broker.kickAll('disconnect-packet');

        await waitFor(() => broker.stats.rejected === 1, 10_000, 'rejected reconnect attempt');
        await waitFor(() => broker.authenticatedClients === 1 && events.connected === 2, 20_000, 'SDK reconnects');
        expect(kc.stats.refreshGrants).toBeGreaterThanOrEqual(2);
    }, 40_000);

    test('broker drops the TCP connection without an MQTT DISCONNECT -> SDK reconnects', async () => {
        const { broker, events, waitFor } = await setup();

        broker.kickAll('socket-destroy');

        await waitFor(() => broker.authenticatedClients === 1 && events.connected === 2, 15_000, 'SDK reconnects');
    }, 30_000);

    test('broker drops the TCP connection without an MQTT DISCONNECT -> OnDisconnected is raised', async () => {
        const { broker, events, waitFor } = await setup();

        broker.kickAll('socket-destroy');

        await waitFor(() => events.connected === 2, 15_000, 'SDK reconnects');
        expect(events.disconnected).toBe(1);
    }, 30_000);

    test('SDK starts while Keycloak is down -> keeps retrying and connects once Keycloak is up', async () => {
        const { broker, kc, events, waitFor } = await setup({ keycloakDown: true });

        await sleep(4_000);
        expect(events.connected).toBe(0);
        await kc.start();

        await waitFor(() => broker.authenticatedClients === 1 && events.connected === 1, 20_000, 'SDK connects');
        expect(kc.stats.passwordGrants).toBe(1);
    }, 40_000);

    test('[ws] access token expires while connected, broker kicks the client -> SDK reconnects', async () => {
        const { broker, kc, events, waitFor } = await setup({ transport: 'ws' });
        broker.kickOnTokenExpiry = true;

        kc.expireAllAccessTokens();

        await waitFor(() => broker.stats.kicked === 1, 2_000, 'broker kicks the expired client');
        await waitFor(() => broker.authenticatedClients === 1 && events.connected === 2, 15_000, 'SDK reconnects');
        expect(kc.stats.refreshGrants).toBe(1);
    }, 30_000);

    // Regression: when the transport closed before CONNACK *without* an 'error' event, mqttConnect() never
    // settled and the connection monitor waited forever -> the SDK never reconnected and stop() hung.
    test('[tcp] reconnect attempt is closed by the server before CONNACK -> SDK keeps retrying', async () => {
        const { broker, events, waitFor } = await setup();

        broker.connectBehaviors.push('close-without-connack');
        broker.kickAll('disconnect-packet');

        await waitFor(() => broker.stats.closedWithoutConnack === 1, 10_000, 'first reconnect attempt dropped');
        await waitFor(() => broker.authenticatedClients === 1 && events.connected === 2, 15_000, 'SDK retries and reconnects');
    }, 40_000);

    test('[ws] ingress answers the reconnect with HTTP 502 (backend restarting) -> SDK keeps retrying', async () => {
        const { broker, kc, events, waitFor } = await setup({ transport: 'ws' });
        broker.kickOnTokenExpiry = true;

        broker.upgradeBehaviors.push('http-502');
        await kc.restart({ wipeSessions: true }); // token suddenly inactive -> kicked

        await waitFor(() => broker.stats.upgradesRejected === 1, 10_000, 'first reconnect attempt gets 502');
        await waitFor(() => broker.authenticatedClients === 1 && events.connected === 2, 15_000, 'SDK retries and reconnects');
    }, 40_000);

    // Regression: with mqtt.js' default keepalive (60 s) a silently dropped connection went unnoticed for 90 s.
    test('[ws] connection silently dropped (black-hole) -> keepalive detects it within ~30 s, SDK reconnects', async () => {
        const { brokerProxy, events, waitFor } = await setup({ transport: 'ws', viaProxy: true });
        if (!brokerProxy) throw new Error('proxy expected');

        await brokerProxy.setMode('blackhole');
        const detectedMs = await waitFor(() => events.disconnected === 1, 45_000, 'SDK notices the dead connection');
        expect(detectedMs).toBeLessThanOrEqual(32_000);

        await brokerProxy.setMode('up');
        await waitFor(() => events.connected === 2, 20_000, 'SDK reconnects');
    }, 90_000);

    // Regression: openid-client has no default timeout for token requests, so a Keycloak that accepts the
    // connection but never answers blocked the reconnection attempt indefinitely.
    test('Keycloak accepts connections but never answers -> token requests time out, SDK keeps retrying', async () => {
        const { broker, kcProxy, events, logger, waitFor } = await setup({ viaProxy: true });
        if (!kcProxy) throw new Error('proxy expected');

        await kcProxy.setMode('blackhole');
        broker.kickAll('disconnect-packet');

        // refresh (15 s timeout) -> password login (15 s timeout) -> attempt fails -> backoff -> next attempt
        await waitFor(() => logger.count('Connection attempt 1 failed') === 1, 45_000, 'first attempt fails on timeout');
        expect(logger.count('Token refresh error')).toBe(1);

        await kcProxy.setMode('up');
        await waitFor(() => broker.authenticatedClients === 1 && events.connected === 2, 45_000, 'SDK reconnects');
    }, 120_000);
});
