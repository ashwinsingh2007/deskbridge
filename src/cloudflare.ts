import { existsSync, readFileSync } from 'node:fs';

const API = 'https://api.cloudflare.com/client/v4';

export interface CertInfo {
  zoneID: string;
  accountID?: string;
  apiToken: string;
}

export interface DnsRecord {
  id: string;
  name: string;
  type: string;
  content: string;
}

/**
 * Read the login that `cloudflared tunnel login` saved: the zone picked in the browser, and a
 * token for it. Undefined when there is none, or it is an old format without a token.
 */
export function readCert(path: string): CertInfo | undefined {
  if (!existsSync(path)) return undefined;
  const m = /-----BEGIN ARGO TUNNEL TOKEN-----([\s\S]*?)-----END ARGO TUNNEL TOKEN-----/.exec(readFileSync(path, 'utf8'));
  if (!m) return undefined;
  try {
    const j = JSON.parse(Buffer.from(m[1].replace(/\s+/g, ''), 'base64').toString('utf8'));
    return typeof j.zoneID === 'string' && j.zoneID && typeof j.apiToken === 'string' && j.apiToken ? j : undefined;
  } catch {
    return undefined;
  }
}

/** The saved login may not use the API (as opposed to: the API could not be reached). */
export class CloudflareDenied extends Error {}

/** The few read-only Cloudflare API calls DeskBridge needs. All changes go through cloudflared. */
export class CloudflareApi {
  constructor(
    private cert: CertInfo,
    private fetcher: typeof fetch = fetch,
  ) {}

  private async get<T>(path: string): Promise<T> {
    let res: Response;
    try {
      res = await this.fetcher(API + path, { headers: { Authorization: `Bearer ${this.cert.apiToken}` }, signal: AbortSignal.timeout(15_000) });
    } catch {
      throw new Error("Couldn't reach Cloudflare. Check your internet connection and try again.");
    }
    if (res.status === 401 || res.status === 403) throw new CloudflareDenied('Cloudflare refused the saved login');
    const body = (await res.json().catch(() => undefined)) as { success?: boolean; result?: T; errors?: { message?: string }[] } | undefined;
    if (!res.ok || !body?.success || body.result == null) {
      throw new Error(`Cloudflare answered with an error: ${body?.errors?.[0]?.message ?? res.status}. Try again.`);
    }
    return body.result;
  }

  /** Domain name of the zone picked at login, e.g. example.com. */
  async zoneName(): Promise<string> {
    return (await this.get<{ name: string }>(`/zones/${encodeURIComponent(this.cert.zoneID)}`)).name.toLowerCase();
  }

  /** Every DNS record, of any type, with exactly this name. */
  async records(hostname: string): Promise<DnsRecord[]> {
    const list = await this.get<DnsRecord[]>(`/zones/${encodeURIComponent(this.cert.zoneID)}/dns_records?per_page=100&name=${encodeURIComponent(hostname)}`);
    return list.filter((r) => r.name.toLowerCase() === hostname);
  }
}
