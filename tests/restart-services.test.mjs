import test from 'node:test';
import assert from 'node:assert/strict';
import { restore, services } from '../scripts/restart-services.mjs';

function fixture(options = {}) {
  const calls = []; const logs = []; let items = options.items || [];
  const proc = s => ({ name: s.name, pm2_env: { status: 'online', pm_cwd: s.cwd, pm_exec_path: `${s.cwd}/${s.entry}`, restart_time: 0 } });
  return { calls, logs, dependencies: {
    exists: path => !options.missing || !path.includes(options.missing),
    wait: async () => {}, log: line => logs.push(line),
    run: (file, args) => {
      calls.push([file, ...args]);
      if (file.includes('mysqladmin')) { if (options.mysqlDown) throw Error('secret'); return 'mysqld is alive'; }
      if (args[1] !== '/usr/local/bin/pm2') return '';
      const [op, target] = args.slice(2);
      if (op === 'jlist') return (options.banner ? '[PM2] Daemon started\n' : '') + JSON.stringify(items, null, 2);
      if (op === 'start') {
        const s = services.find(s => `${s.cwd}/${s.entry}` === target);
        items.push(proc(s));
      } else if (op === 'restart') items = items.map(p => p.name === target ? proc(services.find(s => s.name === target)) : p);
      if (options.crash) items = items.map(p => ({ ...p, pm2_env: { ...p.pm2_env, status: 'errored' } }));
      return '';
    },
  }, proc };
}

test('default restores six services after MySQL; excludes optional services and all build/install commands', async () => {
  const f = fixture(); await restore({}, f.dependencies);
  assert.deepEqual(f.calls[0], ['sudo', '-n', 'service', 'mysql', 'start']);
  const starts = f.calls.filter(c => c[3] === 'start');
  assert.equal(starts.length, 6);
  assert.deepEqual(starts.map(c => c[c.indexOf('--name') + 1]), services.filter(s => s.default).map(s => s.name));
  assert.ok(f.calls.every(c => ['sudo', '/usr/bin/mysqladmin'].includes(c[0])));
  assert.ok(starts.at(-1).includes('run --allow-read --allow-net --unsafely-ignore-certificate-errors'));
});
test('already online processes are preserved', async () => {
  const f = fixture(); const g = fixture({ items: services.map(f.proc) });
  await restore({}, g.dependencies);
  assert.ok(!g.calls.some(c => ['start', 'restart'].includes(c[3])));
});
test('explicit restart works only on selected app', async () => {
  const f = fixture(); const g = fixture({ items: services.map(f.proc) });
  await restore({ SERVICE: 'api', ACTION: 'RESTART_SELECTED' }, g.dependencies);
  assert.deepEqual(g.calls.filter(c => c[3] === 'restart'), [['sudo', '-n', '/usr/local/bin/pm2', 'restart', 'api']]);
});
test('optional service requires explicit selection', async () => {
  const f = fixture(); await restore({ SERVICE: 'shop' }, f.dependencies);
  assert.equal(f.calls.filter(c => c[3] === 'start').length, 1);
});
test('stopped registered process is restarted without changing its environment', async () => {
  const f = fixture(); const p = f.proc(services[0]); p.pm2_env.status = 'stopped';
  const g = fixture({ items: [p], banner: true });
  await restore({ SERVICE: 'login' }, g.dependencies);
  assert.deepEqual(g.calls.filter(c => c[3] === 'restart'), [['sudo', '-n', '/usr/local/bin/pm2', 'restart', 'login']]);
  assert.ok(!g.calls.flat().includes('--update-env'));
});
test('first PM2 daemon startup banner is tolerated', async () => {
  const f = fixture({ banner: true }); await restore({ SERVICE: 'api' }, f.dependencies);
  assert.ok(f.logs.includes('api: online'));
});
test('MySQL failure prevents any PM2 command', async () => {
  const f = fixture({ mysqlDown: true }); await assert.rejects(restore({}, f.dependencies), /MySQL did not respond/);
  assert.ok(!f.calls.some(c => c.includes('/usr/local/bin/pm2')));
});
test('missing deployment prevents mutations', async () => {
  const f = fixture({ missing: 'vega-api-server' }); await assert.rejects(restore({}, f.dependencies), /Missing deployment/);
  assert.equal(f.calls.length, 0);
});
test('unexpected PM2 deployment and duplicate names are rejected before app mutation', async () => {
  for (const items of [[{ name: 'api', pm2_env: { pm_cwd: '/other' } }], [{ name: 'api' }, { name: 'api' }]]) {
    const f = fixture({ items }); await assert.rejects(restore({ SERVICE: 'api' }, f.dependencies), /Unexpected PM2|Duplicate/);
    assert.ok(!f.calls.some(c => ['start', 'restart'].includes(c[3])));
  }
});
test('status does not start MySQL or applications, and does not expose PM2 environment', async () => {
  const f = fixture({ items: [{ name: 'unrelated', pm2_env: { SECRET: 'never-log-this' } }] });
  await restore({ ACTION: 'STATUS' }, f.dependencies);
  assert.ok(!f.calls.some(c => c.includes('start') || c.includes('restart')));
  assert.ok(!f.logs.join('').includes('never-log-this'));
});
test('mysql selection never touches PM2', async () => {
  const f = fixture(); await restore({ SERVICE: 'mysql' }, f.dependencies);
  assert.equal(f.calls.length, 2);
});
test('invalid parameters and crashing app fail clearly', async () => {
  const f = fixture(); await assert.rejects(restore({ SERVICE: 'shell-injection' }, f.dependencies), /Unknown SERVICE/);
  await assert.rejects(restore({ ACTION: 'unknown' }, f.dependencies), /Unknown ACTION/);
  const g = fixture({ crash: true }); await assert.rejects(restore({ SERVICE: 'api' }, g.dependencies), /did not remain online/);
});
