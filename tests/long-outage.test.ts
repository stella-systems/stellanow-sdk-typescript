// Long outage: the connection disappears for minutes (default 3) while the application keeps producing
// messages. Checks that the SDK gets back on its own afterwards and that no message is lost.
//
// Opt-in because it runs for several minutes:
//   RECONNECT_LONG_OUTAGE=1 npx vitest run tests/long-outage.test.ts
// RECONNECT_OUTAGE_MS (default 180000) and RECONNECT_BENCH_RATE (msg/s, default 200) tune the run.
//
// Traffic to the broker (WebSocket) and to Keycloak goes through TcpProxy, which injects the fault:
// - 'refuse':    existing connection reset, new connections refused (backend / ingress down).
// - 'blackhole': packets silently dropped, no error at all (link down, partition, VPN drop). The SDK has to
//                notice on its own (MQTT keepalive, connect/HTTP timeouts).

import type * as OpenIdClient from 'openid-client';
import { describe, expect, test, vi } from 'vitest';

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

import { Producer } from './helpers/producer.ts';
import { createHarness, sleep } from './helpers/sdk-harness.ts';
import type { Harness } from './helpers/sdk-harness.ts';

const RUN = process.env.RECONNECT_LONG_OUTAGE === '1';
const OUTAGE_MS = Number(process.env.RECONNECT_OUTAGE_MS ?? 180_000);
const MESSAGES_PER_TICK = Math.max(1, Math.round(Number(process.env.RECONNECT_BENCH_RATE ?? 200) / 100));

interface Outage {
    name: string;
    begin: (h: Harness) => Promise<void>;
    end: (h: Harness) => Promise<void>;
}

const OUTAGES: Outage[] = [
    {
        name: 'broker unreachable (refused), Keycloak up',
        begin: async (h): Promise<void> => { await h.brokerProxy?.setMode('refuse'); },
        end: async (h): Promise<void> => { await h.brokerProxy?.setMode('up'); },
    },
    {
        name: 'network black-hole (broker + Keycloak)',
        begin: async (h): Promise<void> => {
            await h.brokerProxy?.setMode('blackhole');
            await h.kcProxy?.setMode('blackhole');
        },
        end: async (h): Promise<void> => {
            await h.kcProxy?.setMode('up');
            await h.brokerProxy?.setMode('up');
        },
    },
];

const s = (ms: number): string => `${(ms / 1000).toFixed(1)} s`;

describe.runIf(RUN)(`connection gone for ${OUTAGE_MS / 1000} s`, () => {
    for (const o of OUTAGES) {
        test.concurrent(o.name, async () => {
            const h = await createHarness({ transport: 'ws', viaProxy: true });
            try {
                const producer = new Producer(h, MESSAGES_PER_TICK);
                producer.start();
                await sleep(2_000);

                const heapBefore = process.memoryUsage().heapUsed;
                const acceptedBefore = h.broker.stats.accepted;
                const attemptsBefore = h.logger.count('Attempting connection');
                const outageStart = Date.now();
                await o.begin(h);

                let peakQueue = 0;
                while (Date.now() - outageStart < OUTAGE_MS) {
                    peakQueue = Math.max(peakQueue, h.sdk.messagesInQueueCount());
                    await sleep(1_000);
                }
                const heapAtEnd = process.memoryUsage().heapUsed;

                const outageEnd = Date.now();
                await o.end(h);

                await h.waitFor(
                    () => h.broker.stats.accepted > acceptedBefore && h.events.connected >= 2,
                    180_000,
                    `reconnect after "${o.name}"`
                );
                const reconnectedAt = h.broker.timeline.filter((e) => e.type === 'accepted').at(-1)?.at ?? Date.now();
                const backlog = h.sdk.messagesInQueueCount();

                await h.waitFor(
                    () => h.sdk.messagesInQueueCount() <= MESSAGES_PER_TICK * 5,
                    180_000,
                    'backlog drained'
                );
                const drainedAt = Date.now();

                await sleep(2_000);
                producer.stop();
                const deadline = Date.now() + 60_000;
                while (producer.missing() > 0 && Date.now() < deadline) await sleep(200);

                const latencies = producer.latencies();
                const detectedAt = h.events.timeline.find((e) => e.type === 'disconnected' && e.at >= outageStart)?.at;
                const ids = h.broker.receivedMessageIds;
                const report = {
                    scenario: o.name,
                    outage: s(outageEnd - outageStart),
                    'SDK noticed disconnect after': detectedAt ? s(detectedAt - outageStart) : 'never',
                    'reconnected after restore': s(reconnectedAt - outageEnd),
                    'reconnect attempts during outage': h.logger.count('Attempting connection') - attemptsBefore,
                    'peak queue': peakQueue,
                    'backlog at reconnect': backlog,
                    'drain time': s(drainedAt - reconnectedAt),
                    'heap growth during outage': `${((heapAtEnd - heapBefore) / 1024 / 1024).toFixed(0)} MB`,
                    sent: producer.sentAt.size,
                    lost: producer.missing(),
                    duplicates: ids.length - new Set(ids).size,
                    'latency max': s(latencies[latencies.length - 1] ?? 0),
                    'OnError messages': h.events.errors.length,
                };
                console.log(`\n=== ${o.name} ===`);
                console.table(report);

                expect(producer.missing(), `${producer.missing()} of ${producer.sentAt.size} messages lost`).toBe(0);
            } finally {
                const stopped = await h.shutdown();
                expect(stopped, 'sdk.stop() did not finish within 8 s').toBe(true);
            }
        }, OUTAGE_MS + 8 * 60_000);
    }
});
