// TCP proxy that simulates network failures between the SDK and a backend (broker or Keycloak).
//
// Modes:
// - 'up':        forwards traffic both ways.
// - 'blackhole': silently drops all traffic on existing and new connections (no FIN/RST, no error),
//                like a dead link / partition. New connections are accepted but never answered.
// - 'refuse':    resets existing connections and refuses new ones (ECONNREFUSED), like a backend
//                that is down.
// Switching back to 'up' resets connections that were black-holed (their peers have long given up),
// and accepts/forwards new ones again.

import net from 'node:net';
import type { AddressInfo } from 'node:net';

export type NetworkMode = 'up' | 'blackhole' | 'refuse';

interface Pair {
    client: net.Socket;
    upstream: net.Socket | null;
    frozen: boolean;
}

export class TcpProxy {
    private server: net.Server | null = null;
    private listenPort = 0;
    private pairs = new Set<Pair>();
    private mode: NetworkMode = 'up';

    constructor(private readonly targetPort: number) {}

    public get port(): number {
        return this.listenPort;
    }

    public async start(): Promise<void> {
        if (this.server) return;
        const server = net.createServer((socket) => this.onConnection(socket));
        await new Promise<void>((resolve, reject) => {
            server.once('error', reject);
            server.listen(this.listenPort, '127.0.0.1', () => resolve());
        });
        this.listenPort = (server.address() as AddressInfo).port;
        this.server = server;
    }

    public async stop(): Promise<void> {
        for (const p of this.pairs) this.destroyPair(p);
        this.pairs.clear();
        await this.closeServer();
    }

    public async setMode(mode: NetworkMode): Promise<void> {
        this.mode = mode;
        if (mode === 'blackhole') {
            for (const p of this.pairs) p.frozen = true;
        } else if (mode === 'refuse') {
            for (const p of this.pairs) this.destroyPair(p);
            this.pairs.clear();
            await this.closeServer();
        } else {
            for (const p of this.pairs) {
                if (p.frozen) {
                    this.destroyPair(p);
                    this.pairs.delete(p);
                }
            }
            await this.start();
        }
    }

    private async closeServer(): Promise<void> {
        const server = this.server;
        this.server = null;
        if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    private destroyPair(p: Pair): void {
        p.client.resetAndDestroy();
        p.upstream?.destroy();
    }

    private onConnection(client: net.Socket): void {
        const pair: Pair = { client, upstream: null, frozen: this.mode === 'blackhole' };
        this.pairs.add(pair);
        client.on('error', () => client.destroy());
        client.on('close', () => {
            pair.upstream?.destroy();
            this.pairs.delete(pair);
        });

        if (pair.frozen) {
            client.on('data', () => {}); // swallow, never answer
            return;
        }

        const upstream = net.connect(this.targetPort, '127.0.0.1');
        pair.upstream = upstream;
        upstream.on('error', () => upstream.destroy());
        upstream.on('close', () => {
            if (!pair.frozen) client.destroy();
        });
        client.on('data', (d: Buffer) => {
            if (!pair.frozen) upstream.write(d);
        });
        upstream.on('data', (d: Buffer) => {
            if (!pair.frozen) client.write(d);
        });
        client.on('end', () => {
            if (!pair.frozen) upstream.end();
        });
    }
}
