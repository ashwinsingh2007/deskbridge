#!/usr/bin/env node
// Stands in for cloudflared in tests. State (tunnels, DNS, calls) is a JSON file next to the
// credentials, in FAKE_CF_DIR. Behaves like the real one: `route dns` refuses an existing record.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

const dir = process.env.FAKE_CF_DIR;
const file = join(dir, 'state.json');
const state = JSON.parse(readFileSync(file, 'utf8'));
const args = process.argv.slice(2);
state.calls.push(args.join(' '));
const save = () => writeFileSync(file, JSON.stringify(state));
const fail = (msg) => {
  save();
  console.error(msg);
  process.exit(1);
};
const cmd = args[1];
if (cmd === 'list') {
  const by = args[2] === '--name' ? 'name' : 'id';
  const list = state.tunnels.filter((t) => t[by] === args[3]);
  console.log(list.length ? JSON.stringify(list) : 'null');
} else if (cmd === 'create') {
  if (state.tunnels.some((t) => t.name === args[2])) fail('tunnel with name already exists');
  const t = { id: randomUUID(), name: args[2] };
  state.tunnels.push(t);
  writeFileSync(join(dir, `${t.id}.json`), '{}');
} else if (cmd === 'route') {
  const force = args.includes('--overwrite-dns');
  const [id, hostname] = args.filter((a) => a !== '--overwrite-dns').slice(3);
  const old = state.dns.find((r) => r.name === hostname);
  if (old && !force) fail('Failed to add route: code: 1003, reason: An A, AAAA, or CNAME record with that host already exists.');
  state.dns = state.dns.filter((r) => r.name !== hostname);
  state.dns.push({ id: randomUUID(), name: hostname, type: 'CNAME', content: `${id}.cfargotunnel.com` });
} else if (cmd === 'login') {
  console.error('Please open the following URL and log in with your Cloudflare account:\n');
  console.error('https://dash.cloudflare.com/argotunnel?aud=&callback=https%3A%2F%2Flogin.example.com%2Fabc%3D\n');
  if (process.env.FAKE_CF_LOGIN_FAILS) process.exit(1);
  setTimeout(() => writeFileSync(join(dir, 'cert.pem'), readFileSync(join(dir, 'cert.next'))), 300);
} else if (args.includes('run')) {
  const t = state.tunnels.find((x) => x.name === args.at(-1));
  if (process.env.FAKE_CF_RUN_FAILS) fail(`2026-12-22T10:00:00Z INF Starting tunnel\n2026-12-22T10:00:01Z ERR ${process.env.FAKE_CF_RUN_FAILS}\n2026-12-22T10:00:02Z INF Tunnel server stopped`);
  if (!t || !existsSync(join(dir, `${t.id}.json`))) fail('tunnel credentials file not found');
  console.error('Registered tunnel connection connIndex=0');
  setInterval(() => {}, 1000);
}
save();
