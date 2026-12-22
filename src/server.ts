import type { Express } from 'express';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { createMcpExpressApp } from '@modelcontextprotocol/sdk/server/express.js';
import { mcpAuthRouter, getOAuthProtectedResourceMetadataUrl } from '@modelcontextprotocol/sdk/server/auth/router.js';
import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js';
import { loadConfig, type Config } from './config.js';
import { PathPolicy } from './paths.js';
import { SessionStore } from './sessions.js';
import { AuditLog } from './audit.js';
import { AuthStore, BridgeAuthProvider, SCOPE } from './auth.js';
import { registerTools, type ToolDeps } from './tools.js';
import { JobRunner } from './jobs.js';

const VERSION = '0.1.0';

export function buildApp(cfg: Config): { app: Express; provider: BridgeAuthProvider } {
  const policy = new PathPolicy(cfg.allowedRoots, cfg.denyPatterns);
  const deps: ToolDeps = {
    cfg,
    policy,
    sessions: new SessionStore(cfg.claudeProjectsDir, policy),
    audit: new AuditLog(cfg.dataDir),
    jobs: cfg.send.enabled ? new JobRunner(cfg.dataDir, cfg.send) : undefined,
  };
  const provider = new BridgeAuthProvider(cfg, new AuthStore(cfg.dataDir));

  const publicUrl = new URL(cfg.publicUrl);
  const mcpUrl = new URL('/mcp', publicUrl);

  // Requests arrive through the tunnel with the public Host header, or locally.
  const app = createMcpExpressApp({
    host: '127.0.0.1',
    allowedHosts: [publicUrl.hostname, 'localhost', '127.0.0.1'],
  });
  app.set('trust proxy', 1);

  app.get('/healthz', (_req, res) => {
    res.json({ ok: true, version: VERSION });
  });

  app.use(
    mcpAuthRouter({
      provider,
      issuerUrl: publicUrl,
      resourceServerUrl: mcpUrl,
      scopesSupported: [SCOPE],
      resourceName: 'DeskBridge',
      // Claude keeps its registration; a client secret that expired would force a reconnect.
      clientRegistrationOptions: { clientSecretExpirySeconds: 0 },
    }),
  );
  app.use(provider.loginRouter());

  const auth = requireBearerAuth({
    verifier: provider,
    requiredScopes: [SCOPE],
    resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(mcpUrl),
  });

  // Stateless: a fresh server and transport per request, nothing kept between calls.
  app.post('/mcp', auth, async (req, res) => {
    const server = new McpServer({ name: 'deskbridge', version: VERSION });
    registerTools(server, deps);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on('close', () => {
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (err) {
      console.error('mcp request failed:', err);
      if (!res.headersSent) {
        res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal error' }, id: null });
      }
    }
  });

  const notAllowed = (_req: unknown, res: { status: (n: number) => { json: (b: unknown) => void } }) =>
    res.status(405).json({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed' }, id: null });
  app.get('/mcp', notAllowed);
  app.delete('/mcp', notAllowed);

  return { app, provider };
}

const isMain = import.meta.url === `file://${process.argv[1]}`;
if (isMain) {
  const cfg = loadConfig();
  const { app } = buildApp(cfg);
  app.listen(cfg.port, '127.0.0.1', () => {
    console.log(`DeskBridge ${VERSION} on http://127.0.0.1:${cfg.port}/mcp`);
    console.log(`Public URL: ${cfg.publicUrl}/mcp`);
    console.log(`Allowed folders:\n  ${cfg.allowedRoots.join('\n  ')}`);
    console.log(cfg.send.enabled ? `send_to_session ON (permission mode: ${cfg.send.permissionMode})` : 'send_to_session off');
    if (!cfg.passwordHash) console.warn('No password set: run `npm run set-password` before connecting.');
  });
}
