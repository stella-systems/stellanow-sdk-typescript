// Minimal Keycloak stand-in for reconnection tests.
//
// Serves the OIDC discovery document and the token endpoint (password + refresh_token grants)
// under the same paths the SDK uses: {base}/auth/realms/{realm}/...
//
// Tokens are opaque random strings tied to a "session". This mirrors how Keycloak's
// token introspection behaves: when the user session disappears (Keycloak restarted with
// in-memory sessions, admin logout, session expiry), both the access token and the refresh
// token become inactive immediately, regardless of their `exp`.

import { randomBytes } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

interface Session {
    id: string;
    accessToken: string;
    accessExpiresAt: number;
    refreshToken: string;
    refreshExpiresAt: number;
}

export interface FakeKeycloakOptions {
    realm: string;
    clientId: string;
    username: string;
    password: string;
    accessTokenTtlMs: number;
    refreshTokenTtlMs: number;
}

export interface RestartOptions {
    /** How long Keycloak is unreachable (connection refused) during the restart. */
    downtimeMs?: number;
    /** Drop all user sessions (Keycloak < 25 / in-memory sessions). Defaults to true. */
    wipeSessions?: boolean;
}

export class FakeKeycloak {
    public readonly stats = {
        discoveryRequests: 0,
        passwordGrants: 0,
        refreshGrants: 0,
        refreshRejected: 0,
        loginRejected: 0,
    };

    private server: http.Server | null = null;
    private port = 0;
    private sessions = new Map<string, Session>();

    constructor(private readonly opts: FakeKeycloakOptions) {}

    public get baseUrl(): string {
        return `http://127.0.0.1:${this.port}`;
    }

    public get isRunning(): boolean {
        return this.server !== null;
    }

    public async start(): Promise<void> {
        if (this.server) return;
        const server = http.createServer((req, res) => {
            void this.handle(req, res);
        });
        await new Promise<void>((resolve, reject) => {
            server.once('error', reject);
            server.listen(this.port, '127.0.0.1', () => resolve());
        });
        this.port = (server.address() as AddressInfo).port;
        this.server = server;
    }

    public async stop(): Promise<void> {
        const server = this.server;
        if (!server) return;
        this.server = null;
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    /** Simulates a Keycloak restart: optional downtime and loss of all user sessions. */
    public async restart(options: RestartOptions = {}): Promise<void> {
        const { downtimeMs = 0, wipeSessions = true } = options;
        await this.stop();
        if (wipeSessions) this.sessions.clear();
        if (downtimeMs > 0) await new Promise((r) => setTimeout(r, downtimeMs));
        await this.start();
    }

    /** Forces every issued access token to be expired right now (refresh tokens stay valid). */
    public expireAllAccessTokens(): void {
        for (const s of this.sessions.values()) s.accessExpiresAt = 0;
    }

    /** What a broker would get from introspection / JWT validation. */
    public isAccessTokenActive(token: string): boolean {
        for (const s of this.sessions.values()) {
            if (s.accessToken === token) return Date.now() < s.accessExpiresAt;
        }
        return false;
    }

    private issue(session?: Session): Session {
        const now = Date.now();
        const s: Session = session ?? {
            id: randomBytes(8).toString('hex'),
            accessToken: '',
            accessExpiresAt: 0,
            refreshToken: '',
            refreshExpiresAt: 0,
        };
        s.accessToken = `at_${randomBytes(16).toString('hex')}`;
        s.accessExpiresAt = now + this.opts.accessTokenTtlMs;
        s.refreshToken = `rt_${randomBytes(16).toString('hex')}`;
        s.refreshExpiresAt = now + this.opts.refreshTokenTtlMs;
        this.sessions.set(s.id, s);
        return s;
    }

    private tokenResponse(s: Session): object {
        return {
            access_token: s.accessToken,
            token_type: 'Bearer',
            expires_in: Math.round(this.opts.accessTokenTtlMs / 1000),
            refresh_token: s.refreshToken,
            refresh_expires_in: Math.round(this.opts.refreshTokenTtlMs / 1000),
            'not-before-policy': 0,
            session_state: s.id,
            scope: 'profile email',
        };
    }

    private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
        const realmPath = `/auth/realms/${this.opts.realm}`;
        // Derive URLs from the Host header so the issuer matches when reached through a proxy.
        const issuer = `${req.headers.host ? `http://${req.headers.host}` : this.baseUrl}${realmPath}`;
        const url = new URL(req.url ?? '/', this.baseUrl);

        const json = (status: number, body: object): void => {
            res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
            res.end(JSON.stringify(body));
        };

        if (req.method === 'GET' && url.pathname === `${realmPath}/.well-known/openid-configuration`) {
            this.stats.discoveryRequests++;
            json(200, {
                issuer,
                authorization_endpoint: `${issuer}/protocol/openid-connect/auth`,
                token_endpoint: `${issuer}/protocol/openid-connect/token`,
                jwks_uri: `${issuer}/protocol/openid-connect/certs`,
                grant_types_supported: ['password', 'refresh_token'],
                response_types_supported: ['code'],
                subject_types_supported: ['public'],
                id_token_signing_alg_values_supported: ['RS256'],
                token_endpoint_auth_methods_supported: ['none', 'client_secret_post'],
            });
            return;
        }

        if (req.method === 'POST' && url.pathname === `${realmPath}/protocol/openid-connect/token`) {
            const chunks: Buffer[] = [];
            for await (const chunk of req) chunks.push(chunk as Buffer);
            const form = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));

            if (form.get('client_id') !== this.opts.clientId) {
                json(401, { error: 'unauthorized_client', error_description: 'Invalid client' });
                return;
            }

            const grantType = form.get('grant_type');
            if (grantType === 'password') {
                if (form.get('username') !== this.opts.username || form.get('password') !== this.opts.password) {
                    this.stats.loginRejected++;
                    json(401, { error: 'invalid_grant', error_description: 'Invalid user credentials' });
                    return;
                }
                this.stats.passwordGrants++;
                json(200, this.tokenResponse(this.issue()));
                return;
            }

            if (grantType === 'refresh_token') {
                const rt = form.get('refresh_token');
                const session = [...this.sessions.values()].find((s) => s.refreshToken === rt);
                if (!session || Date.now() >= session.refreshExpiresAt) {
                    this.stats.refreshRejected++;
                    json(400, { error: 'invalid_grant', error_description: 'Session not active' });
                    return;
                }
                this.stats.refreshGrants++;
                json(200, this.tokenResponse(this.issue(session)));
                return;
            }

            json(400, { error: 'unsupported_grant_type' });
            return;
        }

        json(404, { error: 'not_found' });
    }
}
