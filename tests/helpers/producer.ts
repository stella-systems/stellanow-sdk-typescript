// Steady message producer for reconnection benchmarks: enqueues `messagesPerTick` events every 10 ms
// and records when each messageId was enqueued.

import type { Harness } from './sdk-harness.ts';
import {
    EntityType,
    StellaNowEventWrapper,
    StellaNowMessageBase,
    StellaNowMessageWrapper,
} from '../../src/index.ts';

export class Producer {
    public readonly sentAt = new Map<string, number>();
    private timer: NodeJS.Timeout | null = null;

    constructor(
        private readonly h: Harness,
        private readonly messagesPerTick: number
    ) {}

    public start(): void {
        this.timer = setInterval(() => {
            for (let i = 0; i < this.messagesPerTick; i++) {
                const event = StellaNowEventWrapper.fromWrapper(
                    this.h.projectInfo,
                    StellaNowMessageWrapper.fromMessage(
                        new StellaNowMessageBase('user_login', [new EntityType('patron', 'p-1')])
                    )
                );
                this.sentAt.set(event.MessageId, Date.now());
                this.h.sdk.sendEvent(event);
            }
        }, 10);
    }

    public stop(): void {
        if (this.timer) clearInterval(this.timer);
        this.timer = null;
    }

    /** Number of produced messages the broker has not received (yet). */
    public missing(): number {
        let n = 0;
        for (const id of this.sentAt.keys()) if (!this.h.broker.firstReceivedAt.has(id)) n++;
        return n;
    }

    /** Enqueue -> first broker receipt latencies (ms), sorted ascending, for delivered messages. */
    public latencies(): number[] {
        const out: number[] = [];
        for (const [id, sentAt] of this.sentAt) {
            const receivedAt = this.h.broker.firstReceivedAt.get(id);
            if (receivedAt !== undefined) out.push(receivedAt - sentAt);
        }
        return out.sort((a, b) => a - b);
    }
}
