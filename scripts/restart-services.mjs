import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const root = '/var/lib/jenkins/workspace';
export const services = [
  ['login', 'vega-login-server'],
  ['api', 'vega-api-server'],
  ['main-chat', 'vega-main-chat-server'],
  ['checker', 'vega-checker-server'],
  ['iruda-bot', 'vega-iruda-bot'],
  ['static-iruda', 'vega-iruda-bot2'],
  ['shop', 'vega-shop-server'],
  ['stream-assist', 'vega-donation-server'],
].map(([name, job], index) => ({
  name, cwd: `${root}/${job}`, entry: name === 'static-iruda' ? 'index.ts' : 'dist/index.js',
  default: index < 6,
}));

function command(file, args) {
  try {
    return execFileSync(file, args, { encoding: 'utf8', timeout: 60000, maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch {
    // PM2 output and child process errors can include environment secrets. Never echo them.
    throw new Error(`Command failed: ${file} ${args.slice(0, 3).join(' ')} (output withheld)`);
  }
}

export async function restore(env = process.env, dependencies = {}) {
  const run = dependencies.run || command;
  const exists = dependencies.exists || existsSync;
  const wait = dependencies.wait || (ms => new Promise(r => setTimeout(r, ms)));
  const log = dependencies.log || console.log;
  const action = env.ACTION || 'RESTORE_STOPPED';
  const selection = env.SERVICE || 'default';
  if (!['RESTORE_STOPPED', 'RESTART_SELECTED', 'STATUS'].includes(action)) throw new Error('Unknown ACTION');
  if (!['default', 'all', 'mysql', ...services.map(s => s.name)].includes(selection)) throw new Error('Unknown SERVICE');
  const selected = selection === 'mysql' ? [] : services.filter(s => selection === 'all' || (selection === 'default' ? s.default : s.name === selection));
  // Validate all artifacts before changing service state. No install/build fallback.
  for (const s of selected) {
    if (!exists(`${s.cwd}/${s.entry}`) || !exists(`${s.cwd}/.env`)) throw new Error(`Missing deployment entry or .env: ${s.name}; deploy it with its existing Jenkins job first.`);
  }
  const pm2 = (...args) => run('sudo', ['-n', '/usr/local/bin/pm2', ...args]);
  const list = () => {
    const raw = pm2('jlist');
    // PM2 may print a daemon startup banner before JSON on first use after reboot.
    const start = raw.search(/^\s*\[(?:\s*\{|\s*\])/m);
    let data;
    try { data = JSON.parse(start >= 0 ? raw.slice(start).trim() : raw); }
    catch { throw new Error('Could not parse PM2 status (raw output withheld)'); }
    if (!Array.isArray(data)) throw new Error('Unexpected PM2 status');
    return data;
  };
  const find = (items, s) => {
    const matches = items.filter(p => p.name === s.name);
    if (matches.length > 1) throw new Error(`Duplicate PM2 name: ${s.name}`);
    const p = matches[0];
    if (p && (p.pm2_env?.pm_cwd !== s.cwd || p.pm2_env?.pm_exec_path !== `${s.cwd}/${s.entry}`)) throw new Error(`Unexpected PM2 deployment path: ${s.name}; no change made to that process.`);
    return p;
  };
  // MySQL always comes first, including individual application recovery.
  if (action !== 'STATUS') {
    log('MySQL: ensuring service is started');
    run('sudo', ['-n', 'service', 'mysql', 'start']);
  }
  let mysqlReady = false;
  for (let attempt = 0; attempt < (action === 'STATUS' ? 1 : 30); attempt++) {
    try { run('/usr/bin/mysqladmin', ['--protocol=tcp', '--host=127.0.0.1', '--connect-timeout=2', 'ping']); mysqlReady = true; break; }
    catch { if (action !== 'STATUS') await wait(1000); }
  }
  if (!mysqlReady) throw new Error('MySQL did not respond; no application start/restart attempted.');
  log('MySQL: responding');
  if (!selected.length) return;
  let items = list();
  // Preflight all selected identities before restarting any of them.
  for (const s of selected) find(items, s);
  for (const s of selected) {
    const p = find(items, s);
    const status = p?.pm2_env?.status || 'not registered';
    if (action === 'STATUS') { log(`${s.name}: ${status}`); continue; }
    if (status === 'online' && action === 'RESTORE_STOPPED') { log(`${s.name}: already online, skipped`); continue; }
    if (p) pm2('restart', s.name);
    else {
      const interpreter = s.name === 'static-iruda' ? '/usr/bin/deno' : '/usr/local/bin/node';
      const args = ['start', `${s.cwd}/${s.entry}`, '--name', s.name, '--cwd', s.cwd, '--interpreter', interpreter];
      if (s.name === 'static-iruda') args.push('--interpreter-args', 'run --allow-read --allow-net --unsafely-ignore-certificate-errors');
      pm2(...args);
    }
    // Catch immediate crash/restart loops, rather than accepting only the start command's exit code.
    await wait(5000);
    const first = find(list(), s);
    await wait(3000);
    items = list();
    const after = find(items, s);
    if (first?.pm2_env?.status !== 'online' || after?.pm2_env?.status !== 'online' || first.pm2_env.restart_time !== after.pm2_env.restart_time) throw new Error(`${s.name}: did not remain online; inspect that service's Jenkins/PM2 logs.`);
    log(`${s.name}: online`);
  }
  // Do not save/resurrect an unreviewed root PM2 dump or modify boot/system services.
  log(action === 'STATUS' ? 'Status check completed; no application changed.' : 'Service recovery completed; no build or package installation performed.');
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  restore().catch(error => { console.error(error.message); process.exitCode = 1; });
}
