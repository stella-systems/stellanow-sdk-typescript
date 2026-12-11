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

import { FakeKeycloak } from './helpers/fake-keycloak.ts';
import { FakeMqttBroker } from './helpers/fake-mqtt-broker.ts';
import type { Transport } from './helpers/fake-mqtt-broker.ts';
import {
    Credentials,
    EntityType,
    EnvConfig,
    FifoQueue,
    ProjectInfo,
    StellaNowMessageBase,
    StellaNowSDK,
} from '../src/index.ts';
import type { ILogger } from '../src/index.ts';

const ORG_ID = '2b6c3a8e-1f4d-4c55-9a3e-6f0b1d2c3e4f';
const PROJECT_ID = '7d1e2f3a-4b5c-4d6e-8f70-81a2b3c4d5e6';
const OIDC_CLIENT = 'event-ingestor';
const API_KEY = 'api-key';
const API_SECRET = 'api-secret';

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

class CapturingLogger implements ILogger {
    public readonly lines: string[] = [];
    private readonly t0 = Date.now();

    public debug(): void {}
    public info(message: string, ...meta: unknown[]): void { this.push('INFO ', message, meta); }
    public warn(message: string, ...meta: unknown[]): void { this.push('WARN ', message, meta); }
    public error(message: string, ...meta: unknown[]): void { this.push('ERROR', message, meta); }

    public count(substr: string): number {
        return this.lines.filter((l) => l.includes(substr)).length;
    }

    public dump(): string {
        return this.lines.join('\n');
    }

    private push(level: string, message: string, meta: unknown[]): void {
        const t = ((Date.now() - this.t0) / 1000).toFixed(2).padStart(6);
        const line = `+${t}s ${level} ${message}${meta.length ? ' ' + meta.map(String).join(' ') : ''}`;
        this.lines.push(line);
        if (process.env.SDK_TEST_VERBOSE) console.log(line);
    }
}

interface Ctx {
    kc: FakeKeycloak;
    broker: FakeMqttBroker;
    sdk: StellaNowSDK;
    logger: CapturingLogger;
    events: { connected: number; disconnected: number; errors: string[] };
    send: (n: number) => void;
    waitFor: (cond: () => boolean, timeoutMs: number, what: string) => Promise<number>;
}

let active: Ctx | null = null;

interface SetupOptions {
    transport?: Transport;
    /** Start the SDK while Keycloak is unreachable (don't wait for the initial connection). */
    keycloakDown?: boolean;
}

async function setup(opts: SetupOptions = {}): Promise<Ctx> {
    delete process.env.RECONNECT_LIMIT;

    const kc = new FakeKeycloak({
        realm: ORG_ID,
        clientId: OIDC_CLIENT,
        username: API_KEY,
        password: API_SECRET,
        accessTokenTtlMs: 5 * 60_000,
        refreshTokenTtlMs: 30 * 60_000,
    });
    await kc.start(); // allocates the port; stop() keeps it for a later start()
    if (opts.keycloakDown) await kc.stop();

    const broker = new FakeMqttBroker((token) => kc.isAccessTokenActive(token), opts.transport ?? 'tcp');
    await broker.start();

    const logger = new CapturingLogger();
    const sdk = await StellaNowSDK.createWithMqttAndOidc(
        logger,
        EnvConfig.createCustomEnv(kc.baseUrl, broker.url),
        new FifoQueue(),
        ProjectInfo.create(ORG_ID, PROJECT_ID),
        Credentials.create(API_KEY, API_SECRET, '', OIDC_CLIENT)
    );

    const events = { connected: 0, disconnected: 0, errors: [] as string[] };
    sdk.OnConnected.subscribe(() => { events.connected++; });
    sdk.OnDisconnected.subscribe(() => { events.disconnected++; });
    sdk.OnError.subscribe((m) => { events.errors.push(m); });

    const ctx: Ctx = {
        kc, broker, sdk, logger, events,
        send: (n) => {
            for (let i = 0; i < n; i++) {
                const before = sdk.messagesInQueueCount();
                sdk.sendMessage(new StellaNowMessageBase('user_login', [new EntityType('patron', 'p-1')]));
                expect(sdk.messagesInQueueCount()).toBe(before + 1);
            }
        },
        waitFor: async (cond, timeoutMs, what) => {
            const start = Date.now();
            while (!cond()) {
                if (Date.now() - start > timeoutMs) {
                    throw new Error(
                        `Timed out after ${timeoutMs} ms waiting for: ${what}\n` +
                        `broker=${JSON.stringify(broker.stats)} kc=${JSON.stringify(kc.stats)} ` +
                        `events=${JSON.stringify(events)}\n--- SDK log ---\n${logger.dump()}`
                    );
                }
                await sleep(50);
            }
            return Date.now() - start;
        },
    };
    active = ctx;

    await sdk.start();
    if (opts.keycloakDown) return ctx;
    await ctx.waitFor(() => broker.authenticatedClients === 1 && events.connected === 1, 10_000, 'initial connection');
    return ctx;
}

afterEach(async () => {
    const ctx = active;
    active = null;
    if (!ctx) return;
    // stop() waits for the connection monitor; a stuck monitor must fail the test, not hang the suite.
    const stopped = await Promise.race([
        ctx.sdk.stop().then(() => true, () => true),
        sleep(8_000).then(() => false),
    ]);
    await ctx.broker.stop();
    await ctx.kc.stop();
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
});
