// Minimal MQTT 5 broker for reconnection tests (TCP or WebSocket; QoS 0/1 publish, ping, disconnect).
//
// - Authenticates CONNECT by passing the username (= access token in the SDK) to `isTokenActive`.
// - Optionally kicks connected clients whose token became inactive (like EMQX's JWT
//   `disconnect_after_expire`, or an ingestor that re-introspects tokens).
// - Lets a test script how upcoming CONNECT attempts / WebSocket upgrades are handled.
//
// mqtt-packet and ws are transitive dependencies of mqtt.

import mqttPacket from 'mqtt-packet';
import type { Packet } from 'mqtt-packet';
import http from 'node:http';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import { WebSocketServer, createWebSocketStream } from 'ws';

/** How the broker reacts to the next CONNECT packet(s). */
export type ConnectBehavior =
    /** Validate the token; CONNACK 0 if active, CONNACK 0x87 otherwise. */
    | 'auth'
    /** Reply CONNACK 0x87 (Not authorized) regardless of the token. */
    | 'reject'
    /** Close the TCP connection gracefully without sending CONNACK (e.g. proxy/auth backend failure). */
    | 'close-without-connack';

/** How the broker reacts to the next WebSocket upgrade request(s) (ws transport only). */
export type UpgradeBehavior =
    | 'accept'
    /** Answer the upgrade with HTTP 502, like an ingress whose backend is restarting. */
    | 'http-502';

export type Transport = 'tcp' | 'ws';

export type KickMode =
    /** Send MQTT 5 DISCONNECT with a reason code, then close the socket. */
    | 'disconnect-packet'
    /** Destroy the socket without any MQTT packet. */
    | 'socket-destroy';

interface Conn {
    socket: Duplex;
    clientId?: string;
    token?: string;
    authenticated: boolean;
}

const MQTT5 = { protocolVersion: 5 } as const;
const REASON_NOT_AUTHORIZED = 0x87;

export class FakeMqttBroker {
    public readonly stats = {
        connectAttempts: 0,
        accepted: 0,
        rejected: 0,
        closedWithoutConnack: 0,
        upgradesRejected: 0,
        kicked: 0,
    };
    /** messageIds of all PUBLISH packets received (in order, duplicates kept). */
    public readonly receivedMessageIds: string[] = [];
    /** Time (Date.now()) each messageId was first received. */
    public readonly firstReceivedAt = new Map<string, number>();
    /** Timestamped connection events, for measuring outages. */
    public readonly timeline: Array<{ type: 'accepted' | 'kicked'; at: number }> = [];
    /** Behaviours consumed by upcoming CONNECT attempts; when empty, 'auth' is used. */
    public readonly connectBehaviors: ConnectBehavior[] = [];
    /** Behaviours consumed by upcoming WebSocket upgrades; when empty, 'accept' is used. */
    public readonly upgradeBehaviors: UpgradeBehavior[] = [];
    /** Kick authenticated clients once their token becomes inactive. */
    public kickOnTokenExpiry = false;

    private server: net.Server | http.Server | null = null;
    private wss: WebSocketServer | null = null;
    private port = 0;
    private conns = new Set<Conn>();
    private expiryTimer: NodeJS.Timeout | null = null;

    constructor(
        private readonly isTokenActive: (token: string) => boolean,
        private readonly transport: Transport = 'tcp'
    ) {}

    public get url(): string {
        return this.transport === 'ws' ? `ws://127.0.0.1:${this.port}/mqtt` : `mqtt://127.0.0.1:${this.port}`;
    }

    public get authenticatedClients(): number {
        return [...this.conns].filter((c) => c.authenticated).length;
    }

    public async start(): Promise<void> {
        const server = this.transport === 'ws' ? this.createWsServer() : net.createServer((socket) => this.onSocket(socket));
        await new Promise<void>((resolve, reject) => {
            server.once('error', reject);
            server.listen(0, '127.0.0.1', () => resolve());
        });
        this.port = (server.address() as AddressInfo).port;
        this.server = server;
        this.expiryTimer = setInterval(() => this.enforceTokenExpiry(), 100);
    }

    public async stop(): Promise<void> {
        if (this.expiryTimer) clearInterval(this.expiryTimer);
        this.expiryTimer = null;
        for (const c of this.conns) c.socket.destroy();
        this.conns.clear();
        this.wss?.close();
        this.wss = null;
        const server = this.server;
        this.server = null;
        if (server instanceof http.Server) server.closeAllConnections();
        if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    private createWsServer(): http.Server {
        const wss = new WebSocketServer({ noServer: true });
        this.wss = wss;
        const server = http.createServer((_req, res) => {
            res.writeHead(404);
            res.end();
        });
        server.on('upgrade', (req, socket, head) => {
            const behavior = this.upgradeBehaviors.shift() ?? 'accept';
            if (behavior === 'http-502') {
                this.stats.upgradesRejected++;
                socket.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
                return;
            }
            wss.handleUpgrade(req, socket, head, (ws) => this.onSocket(createWebSocketStream(ws)));
        });
        return server;
    }

    /** Drops every authenticated client. */
    public kickAll(mode: KickMode = 'disconnect-packet', reasonCode = REASON_NOT_AUTHORIZED): void {
        for (const c of this.conns) {
            if (c.authenticated) this.kick(c, mode, reasonCode);
        }
    }

    private kick(c: Conn, mode: KickMode, reasonCode: number): void {
        this.stats.kicked++;
        this.timeline.push({ type: 'kicked', at: Date.now() });
        c.authenticated = false;
        if (mode === 'disconnect-packet') {
            this.send(c, { cmd: 'disconnect', reasonCode });
            c.socket.end();
        } else {
            c.socket.destroy();
        }
    }

    private enforceTokenExpiry(): void {
        if (!this.kickOnTokenExpiry) return;
        for (const c of this.conns) {
            if (c.authenticated && c.token !== undefined && !this.isTokenActive(c.token)) {
                this.kick(c, 'disconnect-packet', REASON_NOT_AUTHORIZED);
            }
        }
    }

    private send(c: Conn, packet: Packet): void {
        if (!c.socket.writable) return;
        c.socket.write(mqttPacket.generate(packet, MQTT5));
    }

    private onSocket(socket: Duplex): void {
        const conn: Conn = { socket, authenticated: false };
        this.conns.add(conn);
        const parser = mqttPacket.parser(MQTT5);

        socket.on('data', (buf: Buffer) => parser.parse(buf));
        socket.on('error', () => socket.destroy());
        socket.on('close', () => this.conns.delete(conn));
        parser.on('error', () => socket.destroy());
        parser.on('packet', (packet: Packet) => this.onPacket(conn, packet));
    }

    private onPacket(c: Conn, packet: Packet): void {
        switch (packet.cmd) {
            case 'connect': {
                this.stats.connectAttempts++;
                c.clientId = packet.clientId;
                c.token = packet.username ?? '';
                const behavior = this.connectBehaviors.shift() ?? 'auth';

                if (behavior === 'close-without-connack') {
                    this.stats.closedWithoutConnack++;
                    c.socket.end();
                    return;
                }

                if (behavior === 'reject' || !this.isTokenActive(c.token)) {
                    this.stats.rejected++;
                    this.send(c, { cmd: 'connack', sessionPresent: false, reasonCode: REASON_NOT_AUTHORIZED });
                    c.socket.end();
                    return;
                }

                this.stats.accepted++;
                this.timeline.push({ type: 'accepted', at: Date.now() });
                c.authenticated = true;
                this.send(c, { cmd: 'connack', sessionPresent: false, reasonCode: 0 });
                return;
            }
            case 'publish': {
                if (!c.authenticated) return;
                try {
                    const body = JSON.parse(packet.payload.toString()) as { value?: { metadata?: { messageId?: string } } };
                    const id = body.value?.metadata?.messageId ?? '<unknown>';
                    this.receivedMessageIds.push(id);
                    if (!this.firstReceivedAt.has(id)) this.firstReceivedAt.set(id, Date.now());
                } catch {
                    this.receivedMessageIds.push('<unparseable>');
                }
                if (packet.qos === 1 && packet.messageId !== undefined) {
                    this.send(c, { cmd: 'puback', messageId: packet.messageId, reasonCode: 0 });
                }
                return;
            }
            case 'pingreq':
                this.send(c, { cmd: 'pingresp' });
                return;
            case 'disconnect':
                c.authenticated = false;
                c.socket.end();
                return;
            default:
                return;
        }
    }
}
