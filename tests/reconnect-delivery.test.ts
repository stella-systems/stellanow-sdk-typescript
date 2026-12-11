// Reconnection benchmark under load: how long the SDK is offline after a disruption and whether any
// message is lost or duplicated.
//
// A producer enqueues messages at a steady rate for the whole scenario. Each scenario repeats its
// disruption RECONNECT_BENCH_CYCLES times (default 3) over a WebSocket broker (production uses wss://).
// For every message we record when it was enqueued and when the broker first received it.
//
// Outage  = time from the broker dropping the client to the broker accepting its next CONNECT.
// Backlog = messages queued in the SDK at the moment of reconnect.
// Drain   = time from reconnect until that backlog is published.
// Latency = enqueue -> first received by the broker, over all messages of the scenario.
// A summary table is printed at the end; set SDK_TEST_VERBOSE=1 for the SDK log.
//
// Opt-in because it runs for ~2 minutes:
//   RECONNECT_BENCH=1 npx vitest run tests/reconnect-delivery.test.ts
// RECONNECT_BENCH_RATE sets the producer rate in msg/s (default 200).

import type * as OpenIdClient from 'openid-client';
import { afterAll, afterEach, describe, expect, test, vi } from 'vitest';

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

const CYCLES = Number(process.env.RECONNECT_BENCH_CYCLES ?? 3);
const MESSAGES_PER_TICK = Math.max(1, Math.round(Number(process.env.RECONNECT_BENCH_RATE ?? 200) / 100)); // every 10 ms
const KEYCLOAK_DOWNTIME_MS = 10_000;

interface Disruption {
    name: string;
    /** Breaks the connection. May return a promise that must settle before the next cycle. */
    trigger: (h: Harness) => Promise<void> | void;
}

interface Result {
    scenario: string;
    outagesMs: number[];
    backlogs: number[];
    drainsMs: number[];
    sent: number;
    delivered: number;
    lost: number;
    duplicates: number;
    latencyP50Ms: number;
    latencyP99Ms: number;
    latencyMaxMs: number;
    disconnectEvents: number;
}

const results: Result[] = [];
let active: Harness | null = null;

afterEach(async () => {
    const h = active;
    active = null;
    if (h) await h.shutdown();
});

afterAll(() => {
    if (!results.length) return;
    const fmt = (ms: number): string => `${(ms / 1000).toFixed(2)} s`;
    const avg = (xs: number[]): number => xs.reduce((a, b) => a + b, 0) / xs.length;
    const rows = results.map((r) => ({
        scenario: r.scenario,
        'outage min': fmt(Math.min(...r.outagesMs)),
        'outage avg': fmt(avg(r.outagesMs)),
        'outage max': fmt(Math.max(...r.outagesMs)),
        'backlog max': Math.max(...r.backlogs),
        'drain max': fmt(Math.max(...r.drainsMs)),
        sent: r.sent,
        lost: r.lost,
        duplicates: r.duplicates,
        'latency p50': fmt(r.latencyP50Ms),
        'latency p99': fmt(r.latencyP99Ms),
        'latency max': fmt(r.latencyMaxMs),
    }));
    console.log(`\nReconnect benchmark (${CYCLES} cycles per scenario, ~${MESSAGES_PER_TICK * 100} msg/s, ws transport)`);
    console.table(rows);
});

function percentile(sorted: number[], p: number): number {
    if (!sorted.length) return 0;
    return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
}

async function runScenario(d: Disruption): Promise<Result> {
    const h = await createHarness({ transport: 'ws' });
    active = h;
    const { broker } = h;
    broker.kickOnTokenExpiry = true;

    const producer = new Producer(h, MESSAGES_PER_TICK);
    producer.start();
    await sleep(1_000); // steady state

    const outagesMs: number[] = [];
    const backlogs: number[] = [];
    const drainsMs: number[] = [];
    for (let cycle = 0; cycle < CYCLES; cycle++) {
        const acceptedBefore = broker.stats.accepted;
        const timelineFrom = broker.timeline.length;

        const pending = d.trigger(h);
        await h.waitFor(
            () => broker.stats.accepted > acceptedBefore && broker.authenticatedClients === 1,
            KEYCLOAK_DOWNTIME_MS + 50_000,
            `reconnect after "${d.name}" (cycle ${cycle + 1})`
        );
        backlogs.push(h.sdk.messagesInQueueCount());
        await pending;

        const events = broker.timeline.slice(timelineFrom);
        const kickedAt = events.find((e) => e.type === 'kicked')?.at;
        const acceptedAt = events.find((e) => e.type === 'accepted')?.at;
        if (kickedAt === undefined || acceptedAt === undefined) {
            throw new Error(`cycle ${cycle + 1}: missing kick/accept in broker timeline ${JSON.stringify(events)}`);
        }
        outagesMs.push(acceptedAt - kickedAt);

        // Wait until the backlog is published so the next disruption starts from a clean state.
        await h.waitFor(
            () => h.sdk.messagesInQueueCount() <= MESSAGES_PER_TICK * 5,
            60_000,
            `backlog drained after "${d.name}" (cycle ${cycle + 1})`
        );
        drainsMs.push(Date.now() - acceptedAt);

        // Different dwell times so the disruption hits different phases of the monitor's 2.5 s poll.
        await sleep(1_000 + cycle * 800);
    }

    producer.stop();

    // Let the SDK drain its queue (and mqtt.js its in-flight QoS 1 packets).
    const drainDeadline = Date.now() + 30_000;
    while (producer.missing() > 0 && Date.now() < drainDeadline) await sleep(100);

    const latencies = producer.latencies();

    const result: Result = {
        scenario: d.name,
        outagesMs,
        backlogs,
        drainsMs,
        sent: producer.sentAt.size,
        delivered: latencies.length,
        lost: producer.missing(),
        duplicates: broker.receivedMessageIds.length - new Set(broker.receivedMessageIds).size,
        latencyP50Ms: percentile(latencies, 50),
        latencyP99Ms: percentile(latencies, 99),
        latencyMaxMs: latencies[latencies.length - 1] ?? 0,
        disconnectEvents: h.events.disconnected,
    };
    results.push(result);
    return result;
}

const SCENARIOS: Disruption[] = [
    {
        name: 'token expired -> broker kick',
        trigger: (h) => h.kc.expireAllAccessTokens(),
    },
    {
        name: 'Keycloak restart, sessions lost',
        trigger: (h) => h.kc.restart({ wipeSessions: true }),
    },
    {
        name: `Keycloak down ${KEYCLOAK_DOWNTIME_MS / 1000} s, sessions lost`,
        trigger: (h) => h.kc.restart({ wipeSessions: true, downtimeMs: KEYCLOAK_DOWNTIME_MS }),
    },
    {
        name: 'socket dropped, no DISCONNECT',
        trigger: (h) => h.broker.kickAll('socket-destroy'),
    },
    {
        name: 'token expired + first reconnect gets HTTP 502',
        trigger: (h): void => {
            h.broker.upgradeBehaviors.push('http-502');
            h.kc.expireAllAccessTokens();
        },
    },
];

describe.runIf(process.env.RECONNECT_BENCH === '1')('reconnect time and message delivery under continuous load', () => {
    for (const d of SCENARIOS) {
        test(d.name, async () => {
            const r = await runScenario(d);

            expect(r.lost, `${r.lost} of ${r.sent} messages never reached the broker`).toBe(0);
            expect(r.delivered).toBe(r.sent);
            expect(r.disconnectEvents).toBe(CYCLES);
        }, (CYCLES * (KEYCLOAK_DOWNTIME_MS + 60_000)));
    }
});
