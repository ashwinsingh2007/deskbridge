import type { Config } from '../config.js';
import { expandHome } from '../config.js';
import type { AgentAdapter } from './types.js';
import { findBin } from './types.js';
import { ClaudeCodeAdapter } from './claude.js';
import { CodexAdapter } from './codex.js';
import { GeminiAdapter } from './gemini.js';

export * from './types.js';

export interface AgentInfo {
  id: string;
  label: string;
  enabled: boolean;
  installed: boolean;
  binPath?: string;
  sessionsDir: string;
  canResume: boolean;
  experimental: boolean;
}

/** Build adapters for the enabled local AI tools. */
export function buildAgents(cfg: Config): { adapters: AgentAdapter[]; info: AgentInfo[] } {
  const a = cfg.agents;
  const dir = (d?: string) => (d ? expandHome(d) : undefined);
  const all: [boolean, AgentAdapter][] = [
    [a['claude-code'].enabled, new ClaudeCodeAdapter(a['claude-code'].bin ?? 'claude', dir(a['claude-code'].sessionsDir))],
    [a.codex.enabled, new CodexAdapter(a.codex.bin ?? 'codex', dir(a.codex.sessionsDir))],
    [a.gemini.enabled, new GeminiAdapter(a.gemini.bin ?? 'gemini', dir(a.gemini.sessionsDir), () => cfg.allowedRoots)],
  ];
  const info = all.map(([enabled, ad]) => {
    const binPath = findBin(ad.bin);
    return {
      id: ad.id,
      label: ad.label,
      enabled,
      installed: !!binPath,
      binPath,
      sessionsDir: (ad as { dir?: string }).dir ?? '',
      canResume: ad.canResume,
      experimental: !!ad.experimental,
    };
  });
  return { adapters: all.filter(([enabled]) => enabled).map(([, ad]) => ad), info };
}
