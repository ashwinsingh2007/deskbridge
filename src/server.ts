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
