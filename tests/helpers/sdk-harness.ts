// Shared harness for SDK reconnection tests: fake Keycloak + fake MQTT broker + a real StellaNowSDK.
//
// NOTE: test files using this harness must allow plain-HTTP OIDC issuers themselves (vi.mock is hoisted
// per test file), see the `vi.mock('openid-client', ...)` block in tests/reconnect-token-expiry.test.ts.

import { FakeKeycloak } from './fake-keycloak.ts';
import { FakeMqttBroker } from './fake-mqtt-broker.ts';
import type { Transport } from './fake-mqtt-broker.ts';
import { TcpProxy } from './tcp-proxy.ts';
import {
    Credentials,
    EnvConfig,
    FifoQueue,
    ProjectInfo,
    StellaNowSDK,
} from '../../src/index.ts';
import type { ILogger, StellaNowProjectInfo } from '../../src/index.ts';

export const ORG_ID = '2b6c3a8e-1f4d-4c55-9a3e-6f0b1d2c3e4f';
export const PROJECT_ID = '7d1e2f3a-4b5c-4d6e-8f70-81a2b3c4d5e6';
const OIDC_CLIENT = 'event-ingestor';
const API_KEY = 'api-key';
const API_SECRET = 'api-secret';

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export class CapturingLogger implements ILogger {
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

export interface HarnessOptions {
    transport?: Transport;
    /** Start the SDK while Keycloak is unreachable (don't wait for the initial connection). */
    keycloakDown?: boolean;
    /** Route SDK traffic to the broker and to Keycloak through TcpProxy instances (network fault injection). */
    viaProxy?: boolean;
}

export interface SdkEvents {
    connected: number;
    disconnected: number;
    errors: string[];
    timeline: Array<{ type: 'connected' | 'disconnected'; at: number }>;
}

export interface Harness {
    kc: FakeKeycloak;
    broker: FakeMqttBroker;
    sdk: StellaNowSDK;
    projectInfo: StellaNowProjectInfo;
    logger: CapturingLogger;
    events: SdkEvents;
    /** Proxies in front of the broker / Keycloak; only with `viaProxy`. */
    brokerProxy: TcpProxy | null;
    kcProxy: TcpProxy | null;
    /** Polls `cond` every 50 ms; throws with broker/Keycloak stats and the SDK log on timeout. */
    waitFor: (cond: () => boolean, timeoutMs: number, what: string) => Promise<number>;
    /** Stops SDK, broker and Keycloak. Resolves to false if sdk.stop() did not finish within 8 s. */
    shutdown: () => Promise<boolean>;
}

export async function createHarness(opts: HarnessOptions = {}): Promise<Harness> {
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

    let kcProxy: TcpProxy | null = null;
    let brokerProxy: TcpProxy | null = null;
    let kcUrl = kc.baseUrl;
    let brokerUrl = broker.url;
    if (opts.viaProxy) {
        kcProxy = new TcpProxy(Number(new URL(kc.baseUrl).port));
        brokerProxy = new TcpProxy(Number(new URL(broker.url).port));
        await kcProxy.start();
        await brokerProxy.start();
        kcUrl = `http://127.0.0.1:${kcProxy.port}`;
        const u = new URL(broker.url);
        u.port = String(brokerProxy.port);
        brokerUrl = u.toString();
    }

    const logger = new CapturingLogger();
    const projectInfo = ProjectInfo.create(ORG_ID, PROJECT_ID);
    const sdk = await StellaNowSDK.createWithMqttAndOidc(
        logger,
        EnvConfig.createCustomEnv(kcUrl, brokerUrl),
        new FifoQueue(),
        projectInfo,
        Credentials.create(API_KEY, API_SECRET, '', OIDC_CLIENT)
    );

    const events: SdkEvents = { connected: 0, disconnected: 0, errors: [], timeline: [] };
    sdk.OnConnected.subscribe(() => {
        events.connected++;
        events.timeline.push({ type: 'connected', at: Date.now() });
    });
    sdk.OnDisconnected.subscribe(() => {
        events.disconnected++;
        events.timeline.push({ type: 'disconnected', at: Date.now() });
    });
    sdk.OnError.subscribe((m) => { events.errors.push(m); });

    const waitFor = async (cond: () => boolean, timeoutMs: number, what: string): Promise<number> => {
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
    };

    const shutdown = async (): Promise<boolean> => {
        // stop() waits for the connection monitor; a stuck monitor must not hang the suite.
        const stopped = await Promise.race([
            sdk.stop().then(() => true, () => true),
            sleep(8_000).then(() => false),
        ]);
        await brokerProxy?.stop();
        await kcProxy?.stop();
        await broker.stop();
        await kc.stop();
        return stopped;
    };

    await sdk.start();
    if (!opts.keycloakDown) {
        await waitFor(() => broker.authenticatedClients === 1 && events.connected === 1, 10_000, 'initial connection');
    }

    return { kc, broker, sdk, projectInfo, logger, events, brokerProxy, kcProxy, waitFor, shutdown };
}
