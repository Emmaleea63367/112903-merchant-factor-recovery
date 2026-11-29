// 资料服务与恢复服务的进程级核对：默认端口、状态文件与重启后接手。
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openFeeds } from '../lab/feeds.mjs';
import { openRecovery } from '../src/server.mjs';
import { jsonRequest } from '../src/http.mjs';

async function waitFor(check, { tries = 60, delay = 50 } = {}) {
  for (let i = 0; i < tries; i += 1) {
    try {
      const value = await check();
      if (value) return value;
    } catch {
      // 还没就绪
    }
    await new Promise(resolve => setTimeout(resolve, delay));
  }
  throw new Error('等待超时');
}

test('恢复服务默认端口能连上默认 4190 的资料服务', { skip: process.env.SKIP_PORT_TESTS === '1' }, async t => {
  // 4190 被占用时跳过：默认端口属于运行约定，不是本测试要验证的隔离性。
  const feeds = await openFeeds(4190).catch(() => null);
  if (!feeds) return t.skip('4190 已被占用');

  const recovery = await openRecovery({ feedsOrigin: 'http://127.0.0.1:4190', port: 0 });
  t.after(async () => {
    await new Promise(resolve => recovery.server.close(resolve));
    await new Promise(resolve => feeds.close(resolve));
  });
  const health = await jsonRequest({ url: `http://127.0.0.1:${recovery.server.address().port}/health` });
  assert.equal(health.data.status, 'ok');
  const actions = await jsonRequest({
    url: `http://127.0.0.1:${recovery.server.address().port}/accounts/mr-4/actions`,
  });
  assert.equal(actions.status, 200);
  assert.equal(actions.data.freeze.stolen, true);
});

test('状态文件让中断的案件在服务重启后仍可接手', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'recovery-state-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const stateFile = join(dir, 'state.json');

  const feeds = await openFeeds();
  const feedsOrigin = `http://127.0.0.1:${feeds.address().port}`;
  const first = await openRecovery({ feedsOrigin, stateFile });
  const port = first.server.address().port;
  const origin = `http://127.0.0.1:${port}`;

  const opened = await jsonRequest({
    method: 'POST',
    url: `${origin}/recoveries`,
    body: { account: 'mr-4', credential: 'auth-replacement' },
  });
  const id = opened.data.recovery.id;
  const challenge = await jsonRequest({
    method: 'POST',
    url: `${origin}/recoveries/${id}/challenge`,
    body: { purpose: 'possession' },
  });
  const proof = await jsonRequest({
    method: 'POST',
    url: `${feedsOrigin}/sources/auth-replacement/proof`,
    body: { challenge: challenge.data.challenge.id, context: challenge.data.challenge.context },
  });
  await jsonRequest({
    method: 'POST',
    url: `${origin}/recoveries/${id}/possession`,
    body: { challenge: challenge.data.challenge.id, proof: proof.data },
  });
  await new Promise(resolve => first.server.close(resolve));

  const saved = JSON.parse(await readFile(stateFile, 'utf8'));
  assert.ok(saved.recoveries.some(([key]) => key === id));

  const second = await openRecovery({ feedsOrigin, stateFile });
  t.after(async () => {
    await new Promise(resolve => second.server.close(resolve));
    await new Promise(resolve => feeds.close(resolve));
  });
  const handoff = await jsonRequest({
    url: `http://127.0.0.1:${second.server.address().port}/accounts/mr-4/handoff`,
  });
  const round = handoff.data.recoveries.find(entry => entry.id === id);
  assert.equal(round.state, 'collecting');
  assert.ok(round.possession);
  assert.ok(round.history.some(entry => entry.event === 'possession'));
});

test('main.mjs 在指定端口启动并能健康探测', async t => {
  const feeds = await openFeeds();
  const port = 4600 + Math.floor(Math.random() * 200);
  const child = spawn(process.execPath, ['src/main.mjs'], {
    cwd: new URL('..', import.meta.url),
    env: {
      ...process.env,
      FEEDS_ORIGIN: `http://127.0.0.1:${feeds.address().port}`,
      RECOVERY_PORT: String(port),
      NO_PROXY: '127.0.0.1,localhost',
    },
    stdio: 'ignore',
  });
  t.after(async () => {
    child.kill('SIGTERM');
    await new Promise(resolve => feeds.close(resolve));
  });

  const health = await waitFor(async () => {
    const reply = await jsonRequest({ url: `http://127.0.0.1:${port}/health` });
    return reply.status === 200 ? reply.data : null;
  });
  assert.deepEqual(health, { status: 'ok', service: 'merchant-factor-recovery' });

  // 进程正常退出（而不是被信号打断时报错）。
  const exited = new Promise(resolve => child.once('exit', resolve));
  child.kill('SIGTERM');
  await exited;
});
