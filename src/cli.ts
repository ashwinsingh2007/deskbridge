import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';
import { loadConfig, updateConfigFile } from './config.js';
import { AuthStore, hashPassword } from './auth.js';

async function askHidden(question: string): Promise<string> {
  const muted = new Writable({ write: (_c, _e, cb) => cb() });
  process.stdout.write(question);
  const rl = createInterface({ input: process.stdin, output: muted, terminal: true });
  const answer = await new Promise<string>((res) => rl.question('', res));
  rl.close();
  process.stdout.write('\n');
  return answer;
}

async function main() {
  const cmd = process.argv[2];
  if (cmd === 'set-password') {
    loadConfig(); // fail early when there is no config
    const a = await askHidden('New password (12+ characters): ');
    if (a.length < 12) throw new Error('Use at least 12 characters.');
    const b = await askHidden('Again: ');
    if (a !== b) throw new Error('Passwords do not match.');
    updateConfigFile('passwordHash', hashPassword(a));
    const n = new AuthStore(loadConfig().dataDir).revokeAll();
    console.log(`Password saved. ${n} old token(s) revoked. Restart the server to use the new password.`);
  } else if (cmd === 'revoke-all') {
    const n = new AuthStore(loadConfig().dataDir).revokeAll();
    console.log(`Revoked ${n} token(s). Connected apps must sign in again.`);
  } else {
    console.log('Usage: tsx src/cli.ts set-password | revoke-all');
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
