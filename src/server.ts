import type { Express } from 'express';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { createMcpExpressApp } from '@modelcontextprotocol/sdk/server/express.js';
import { mcpAuthRouter, getOAuthProtectedResourceMetadataUrl } from '@modelcontextprotocol/sdk/server/auth/router.js';
import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js';
import { SCOPE, type BridgeAuthProvider } from './auth.js';
import { registerTools, serverInstructions, type ToolDeps } from './tools.js';
import { VERSION } from './version.js';

/** The MCP side: OAuth endpoints, the sign-in page and /mcp. Rebuilt when the public URL or settings change. */
export function buildMcpApp(publicUrlStr: string, provider: BridgeAuthProvider, deps: ToolDeps): Express {
  const publicUrl = new URL(publicUrlStr);
  const mcpUrl = new URL('/mcp', publicUrl);

  // Requests arrive through the tunnel with the public Host header, or locally.
  const app = createMcpExpressApp({
    host: '127.0.0.1',
    allowedHosts: [publicUrl.hostname, 'localhost', '127.0.0.1'],
  });
  app.set('trust proxy', 1);

  // DESKBRIDGE_REQUEST_LOG=1: one line per request on stdout (the service log), to see what a new
  // AI app sends while connecting. Never logs query strings, bodies or tokens: only the JSON-RPC method.
  if (process.env.DESKBRIDGE_REQUEST_LOG === '1') {
    app.use((req, res, next) => {
      const t0 = Date.now();
      const path = String(req.originalUrl || req.url).split('?')[0];
      res.on('close', () => {
        if (path === '/healthz') return;
        const body: unknown = req.body;
        const rpc = body && typeof body === 'object' ? ([] as unknown[]).concat(body).map((m) => (m as { method?: string } | null)?.method).filter(Boolean).join(',') : '';
        const h = (name: string, n: number) => String(req.headers[name] ?? '').slice(0, n);
        console.log(
          `[req] ${new Date().toISOString()} ${req.method} ${path} ${res.statusCode} ${Date.now() - t0}ms auth=${req.headers.authorization ? 'yes' : 'no'} accept="${h('accept', 80)}" ct="${h('content-type', 40)}" rpc=${rpc} ua="${h('user-agent', 80)}"`,
        );
      });
      next();
    });
  }

  app.get('/healthz', (_req, res) => {
    res.json({ ok: true, name: 'deskbridge', version: VERSION });
  });

  app.use(
    mcpAuthRouter({
      provider,
      issuerUrl: publicUrl,
      resourceServerUrl: mcpUrl,
      scopesSupported: [SCOPE],
      resourceName: 'DeskBridge',
      // Apps keep their registration; a client secret that expired would force a reconnect.
      clientRegistrationOptions: { clientSecretExpirySeconds: 0 },
    }),
  );
  app.use(provider.loginRouter());

  const auth = requireBearerAuth({
    verifier: provider,
    requiredScopes: [SCOPE],
    resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(mcpUrl),
  });

  // Stateless: a fresh MCP server and transport per request, nothing kept between calls.
  app.post('/mcp', auth, async (req, res) => {
    const server = new McpServer({ name: 'deskbridge', version: VERSION }, { instructions: serverInstructions(deps) });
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

  return app;
}
