import type { RequestHandler } from 'express';
import { configPath, loadConfig, patchConfigFile, type Config } from './config.js';
import { MemoryStore } from './memory.js';
import { statSync } from 'node:fs';
import type { Exposure } from './expose.js';
import { JarvisPairing } from './jarvis.js';
import { Inbox, HookStore } from './channels.js';
import { LiveDeliveries } from './deliveries.js';
import { route, askWith, type RouterSources, type RouteResult } from './router.js';
import { PathPolicy } from './paths.js';
import { SessionStore } from './sessions.js';
import { SearchIndex } from './search.js';
import { AuditLog } from './audit.js';
import { AuthStore, BridgeAuthProvider } from './auth.js';
import { JobRunner } from './jobs.js';
import { AcpManager, DEFAULT_ACP_COMMANDS, type AcpAgentSpec } from './acp.js';
import { buildAgents, type AgentInfo } from './agents/index.js';
import { buildMcpApp } from './server.js';
import { LiveRegistry } from './live.js';
import { TunnelManager } from './tunnel.js';
import type { ToolDeps } from './tools.js';

const LABELS: Record<string, string> = { 'claude-code': 'Claude Code', codex: 'Codex CLI', gemini: 'Gemini CLI' };

/** Enabled local tools that can run live over ACP, with their start commands. */
export function acpSpecs(cfg: Config): AcpAgentSpec[] {
  return (Object.keys(cfg.agents) as (keyof Config['agents'])[])
    .filter((id) => cfg.agents[id].enabled)
    .map((id) => ({ id, label: LABELS[id] ?? id, command: cfg.agents[id].acp ?? DEFAULT_ACP_COMMANDS[id] }))
    .filter((s) => s.command?.length);
}

/**
 * Everything DeskBridge runs, built from the config. Settings changed in the dashboard
 * are applied here without a restart; the MCP app is rebuilt behind a stable handler.
 */
export class Runtime {
  cfg: Config;
  readonly audit: AuditLog;
  readonly jobs: JobRunner;
  readonly deliveries: LiveDeliveries;
  readonly acp: AcpManager;
  readonly provider: BridgeAuthProvider;
  readonly memory: MemoryStore;
  readonly jarvis: JarvisPairing;
  /** Phones and other apps paired for exposed ports (deskbridge expose). */
  readonly devices: JarvisPairing;
  readonly inbox: Inbox;
  readonly hooks: HookStore;
  private cfgMtime = 0;
  private cfgChecked = 0;
  readonly tunnel: TunnelManager;
  deps!: ToolDeps;
  private search?: SearchIndex;
  agents: AgentInfo[] = [];
  /** Public URL in use now (the tunnel's, in quick mode). */
  publicUrl: string;
  private mcp!: RequestHandler;
  private indexTimer?: NodeJS.Timeout;

  constructor(readonly path = configPath()) {
    this.cfg = loadConfig(path);
    this.audit = new AuditLog(this.cfg.dataDir);
    this.jobs = new JobRunner(this.cfg.dataDir, this.cfg.send);
    this.deliveries = new LiveDeliveries(this.cfg.dataDir);
    this.acp = new AcpManager(this.cfg.dataDir, [], { permissionTimeoutMinutes: this.cfg.send.approvalTimeoutMinutes, maxConcurrent: this.cfg.send.maxConcurrent });
    this.provider = new BridgeAuthProvider(() => this.cfg, new AuthStore(this.cfg.dataDir));
    this.memory = new MemoryStore(this.cfg.dataDir);
    this.jarvis = new JarvisPairing(this.cfg.dataDir);
    this.devices = new JarvisPairing(this.cfg.dataDir, { file: 'devices.json', prefix: 'dbd_', defaultName: 'Phone' });
    this.inbox = new Inbox(this.cfg.dataDir);
    this.hooks = new HookStore(this.cfg.dataDir);
    this.cfgMtime = this.mtime();
    this.tunnel = new TunnelManager(this.cfg.dataDir, this.cfg.port);
    this.publicUrl = this.cfg.tunnel.mode === 'named' && this.cfg.tunnel.hostname ? `https://${this.cfg.tunnel.hostname}` : this.cfg.publicUrl;
    this.tunnel.on('url', (url: string) => this.setPublicUrl(url));
    this.build();
    // Pick up jobs that kept running while DeskBridge restarted.
    this.jobs.resumeOrphans((agent) => this.deps.sessions.adapters.find((a) => a.id === agent));
  }

  private build(): void {
    const policy = new PathPolicy(this.cfg.allowedRoots, this.cfg.denyPatterns);
    const { adapters, info } = buildAgents(this.cfg);
    this.agents = info;
    const sessions = new SessionStore(adapters, policy);
    this.jobs.opts = this.cfg.send;
    this.acp.specs = acpSpecs(this.cfg);
    this.acp.opts = { permissionTimeoutMinutes: this.cfg.send.approvalTimeoutMinutes, maxConcurrent: this.cfg.send.maxConcurrent, mode: this.cfg.send.liveMode };
    if (this.search) this.search.store = sessions;
    else this.search = new SearchIndex(this.cfg.dataDir, sessions);
    this.deps = {
      cfg: this.cfg,
      policy,
      sessions,
      search: this.search,
      audit: this.audit,
      jobs: this.jobs,
      deliveries: this.deliveries,
      acp: this.acp,
      live: new LiveRegistry(this.cfg.dataDir),
      clientName: (id) => this.provider.clientName(id),
      memory: this.memory,
      clientAllowed: (id) => this.provider.clientAllowed(id),
      route: (text) => this.routeMessage(text),
    };
    this.mcp = buildMcpApp(this.publicUrl, this.provider, this.deps);
  }

  private mtime(): number {
    try {
      return statSync(this.path).mtimeMs;
    } catch {
      return 0;
    }
  }

  /** Pick up config changes made outside the dashboard (deskbridge expose), at most once a second. */
  reloadIfChanged(): void {
    const now = Date.now();
    if (now - this.cfgChecked < 1000) return;
    this.cfgChecked = now;
    const m = this.mtime();
    if (!m || m === this.cfgMtime) return;
    this.cfgMtime = m;
    try {
      this.cfg = loadConfig(this.path);
      this.build();
    } catch {
      // a half-written or invalid file: keep the settings in use
    }
  }

  routerSources(): RouterSources {
    const d = this.deps;
    return {
      sessions: () => d.sessions.list({ limit: 200 }),
      liveIds: () => new Set((d.live?.list() ?? []).map((l) => l.sessionId)),
      recent: async (s, n) => (await d.sessions.context(s.sessionId, { agent: s.agent, messages: n, maxCharsPerMessage: 300 })).messages,
    };
  }

  /** Which session a message that names none belongs to, decided by the user's configured AI. */
  routeMessage(text: string): Promise<RouteResult> {
    return route(text, this.routerSources(), askWith(this.cfg.router));
  }

  exposures(): Exposure[] {
    this.reloadIfChanged();
    return this.cfg.expose;
  }

  /** Stable request handler for the MCP port. */
  handler: RequestHandler = (req, res, next) => this.mcp(req, res, next);

  connectorUrl(): string {
    return `${this.publicUrl}/mcp`;
  }

  setPublicUrl(url: string): void {
    if (url === this.publicUrl) return;
    this.publicUrl = url.replace(/\/+$/, '');
    this.build();
  }

  /** Save a settings change to the config file and apply it. */
  apply(patch: Record<string, unknown>): Config {
    const tunnelBefore = JSON.stringify(this.cfg.tunnel);
    this.cfg = patchConfigFile(patch, this.path);
    this.cfgMtime = this.mtime();
    if (JSON.stringify(this.cfg.tunnel) !== tunnelBefore) {
      if (this.cfg.tunnel.mode === 'named' && this.cfg.tunnel.hostname) this.publicUrl = `https://${this.cfg.tunnel.hostname}`;
      if (this.cfg.tunnel.mode === 'none') this.publicUrl = this.cfg.publicUrl;
      this.tunnel.start(this.cfg.tunnel);
    }
    this.build();
    void this.deps.search.refresh(60_000).catch((e) => console.error('index refresh failed:', e));
    return this.cfg;
  }

  /** Start background work: the tunnel and the search index. */
  startBackground(): void {
    // Live deliveries that were still being watched when DeskBridge stopped.
    const live = new LiveRegistry(this.cfg.dataDir);
    this.deliveries.resume((id) => live.find(id)?.status);
    this.tunnel.start(this.cfg.tunnel);
    const index = () => void this.deps.search.refresh(120_000).catch((e) => console.error('index refresh failed:', e));
    index();
    this.indexTimer = setInterval(index, 10 * 60_000);
    this.indexTimer.unref();
  }

  stop(): void {
    this.acp.stopAll();
    this.tunnel.stop();
    if (this.indexTimer) clearInterval(this.indexTimer);
    this.memory.close();
  }
}
