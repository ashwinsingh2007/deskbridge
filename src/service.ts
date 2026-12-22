import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { homedir, platform } from 'node:os';
import { join } from 'node:path';
import { PKG_ROOT } from './version.js';

const LABEL = 'dev.deskbridge';

function startCommand(): { node: string; script: string } {
  return { node: process.execPath, script: join(PKG_ROOT, 'dist', 'cli.js') };
}

const xml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** Start DeskBridge at login: launchd on macOS, systemd --user on Linux, Task Scheduler on Windows. */
export function install(): string {
  const { node, script } = startCommand();
  if (!existsSync(script)) throw new Error(`Build first: ${script} is missing (npm run build).`);
  if (PKG_ROOT.includes('_npx')) {
    throw new Error('Install DeskBridge globally first so the path stays put: npm install -g deskbridge-cli, then deskbridge install');
  }
  const logDir = join(homedir(), '.deskbridge');
  mkdirSync(logDir, { recursive: true });
  const os = platform();

  if (os === 'darwin') {
    const plist = join(homedir(), 'Library', 'LaunchAgents', `${LABEL}.plist`);
    mkdirSync(join(homedir(), 'Library', 'LaunchAgents'), { recursive: true });
    writeFileSync(
      plist,
      `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key><array><string>${xml(node)}</string><string>${xml(script)}</string><string>start</string><string>--no-open</string></array>
  <key>EnvironmentVariables</key><dict><key>PATH</key><string>${xml(process.env.PATH ?? '')}</string></dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>AbandonProcessGroup</key><true/>
  <key>StandardOutPath</key><string>${xml(join(logDir, 'server.log'))}</string>
  <key>StandardErrorPath</key><string>${xml(join(logDir, 'server.log'))}</string>
</dict></plist>
`,
    );
    const uid = process.getuid?.() ?? 501;
    try {
      execFileSync('launchctl', ['bootout', `gui/${uid}/${LABEL}`], { stdio: 'ignore' });
    } catch {
      // not loaded yet
    }
    execFileSync('launchctl', ['bootstrap', `gui/${uid}`, plist]);
    return `Installed as a login item (${plist}). Logs: ${join(logDir, 'server.log')}`;
  }

  if (os === 'linux') {
    const dir = join(homedir(), '.config', 'systemd', 'user');
    mkdirSync(dir, { recursive: true });
    const unit = join(dir, 'deskbridge.service');
    writeFileSync(
      unit,
      `[Unit]
Description=DeskBridge
After=network-online.target

[Service]
ExecStart="${node}" "${script}" start --no-open
Restart=always
RestartSec=5
# Jobs run in their own process groups; let them finish if the server restarts.
KillMode=process
Environment=PATH=${process.env.PATH ?? ''}

[Install]
WantedBy=default.target
`,
    );
    execFileSync('systemctl', ['--user', 'daemon-reload']);
    execFileSync('systemctl', ['--user', 'enable', '--now', 'deskbridge.service']);
    return `Installed as a systemd user service (${unit}). Logs: journalctl --user -u deskbridge`;
  }

  if (os === 'win32') {
    const tr = `"${node}" "${script}" start --no-open`;
    execFileSync('schtasks', ['/Create', '/SC', 'ONLOGON', '/TN', 'DeskBridge', '/TR', tr, '/RL', 'LIMITED', '/F']);
    execFileSync('schtasks', ['/Run', '/TN', 'DeskBridge']);
    return 'Installed as a Task Scheduler task that starts at login.';
  }

  throw new Error(`Starting at login is not supported on ${os} yet. Run "deskbridge start" yourself.`);
}

export function uninstall(): string {
  const os = platform();
  if (os === 'darwin') {
    const uid = process.getuid?.() ?? 501;
    try {
      execFileSync('launchctl', ['bootout', `gui/${uid}/${LABEL}`], { stdio: 'ignore' });
    } catch {
      // not loaded
    }
    rmSync(join(homedir(), 'Library', 'LaunchAgents', `${LABEL}.plist`), { force: true });
    return 'Removed the login item.';
  }
  if (os === 'linux') {
    try {
      execFileSync('systemctl', ['--user', 'disable', '--now', 'deskbridge.service'], { stdio: 'ignore' });
    } catch {
      // not installed
    }
    rmSync(join(homedir(), '.config', 'systemd', 'user', 'deskbridge.service'), { force: true });
    return 'Removed the systemd user service.';
  }
  if (os === 'win32') {
    execFileSync('schtasks', ['/Delete', '/TN', 'DeskBridge', '/F']);
    return 'Removed the Task Scheduler task.';
  }
  return 'Nothing to remove.';
}
