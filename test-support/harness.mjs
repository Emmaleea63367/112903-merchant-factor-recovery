// 测试夹具：把一组合成资料写入临时目录，启动资料服务与恢复服务，
// 并提供带状态的客户端。每个场景独占自己的目录与服务端口。

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openFeeds } from '../lab/feeds.mjs';
import { openRecovery } from '../src/server.mjs';

export const BASE = {
  directory: [
    { id: 'manager', account: 'mr-4', merchant: 'cobalt', credential: 'auth-original', person: 'p-21' },
    { id: 'team', account: 'clerk-9', merchant: 'cobalt', credential: 'auth-clerk', person: 'p-92' },
    { id: 'corp-p', role: 'company-contact', person: 'p-39' },
    { id: 'shift-p', role: 'duty-lead', person: 'p-39' },
    { id: 'shift-q', role: 'duty-lead', person: 'p-48' },
  ],
  contacts: [
    { id: 'corp-1', account: 'mr-4', actor: 'corp-p', request: 'recovery-1', credential: 'auth-replacement', at: '2030-04-18T09:10:00Z' },
    { id: 'corp-2', account: 'mr-4', actor: 'corp-p', request: 'recovery-2', credential: 'auth-other', at: '2030-04-18T09:11:00Z' },
    { id: 'corp-w', retracts: 'corp-1', at: '2030-04-18T09:14:00Z' },
  ],
  shift: [
    { id: 'shift-1', account: 'mr-4', actor: 'shift-p', request: 'recovery-1', credential: 'auth-replacement', at: '2030-04-18T09:12:00Z' },
    { id: 'shift-2', account: 'mr-4', actor: 'shift-q', request: 'recovery-1', credential: 'auth-replacement', at: '2030-04-18T09:13:00Z' },
  ],
  'auth-original': [
    { id: 'enroll-o', account: 'mr-4', credential: 'auth-original', userVerified: true },
  ],
  'auth-clerk': [
    { id: 'enroll-c', account: 'clerk-9', credential: 'auth-clerk', userVerified: true },
  ],
  'auth-replacement': [
    { id: 'enroll-r', request: 'recovery-1', credential: 'auth-replacement', userVerified: true },
  ],
  'auth-other': [
    { id: 'enroll-b', request: 'recovery-2', credential: 'auth-other', userVerified: true },
  ],
  security: [
    { id: 'risk-1', account: 'mr-4', credential: 'auth-original', kind: 'lost', at: '2030-04-18T09:04:00Z' },
  ],
  operations: [
    { id: 'manager-session', account: 'mr-4', kind: 'session', credential: 'auth-original', generation: 'before-loss', at: '2030-04-18T09:01:00Z' },
    { id: 'clerk-session', account: 'clerk-9', kind: 'session', credential: 'auth-clerk', generation: 'normal', at: '2030-04-18T09:01:10Z' },
    { id: 'pending-confirmation', account: 'mr-4', credential: 'auth-original', action: 'change-settlement-contact', issuedAt: '2030-04-18T09:02:10Z', consumedAt: null },
    { id: 'old-confirmation', account: 'mr-4', credential: 'auth-original', action: 'change-settlement-contact', issuedAt: '2030-04-18T09:02:30Z', consumedAt: '2030-04-18T09:03:00Z' },
  ],
};

// 深拷贝一份基础资料并允许逐源替换。
// retract 控制是否保留基础资料里“corp-1 被撤回”的追加记录：
// 正路场景通常去掉它，撤回场景则专门保留。
export function data(overrides = {}, { retract = true } = {}) {
  const result = {};
  for (const key of Object.keys(BASE)) result[key] = structuredClone(BASE[key]);
  for (const [source, records] of Object.entries(overrides)) result[source] = structuredClone(records);
  if (!retract) result.contacts = result.contacts.filter(record => !record.retracts);
  return result;
}

export function cleanData(overrides = {}) {
  return data(overrides, { retract: false });
}

// 可调时钟：测试通过 clock.advance 推进时间。
export function testClock(start = '2030-04-18T10:00:00Z') {
  let current = Date.parse(start);
  const clock = () => new Date(current).toISOString();
  clock.advance = ms => {
    current += ms;
    return clock();
  };
  clock.set = value => {
    current = Date.parse(value);
    return clock();
  };
  clock.now = () => current;
  return clock;
}

export async function scenario(t, { sources = cleanData(), clock = testClock(), stateFile = null, reload = false } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'factor-recovery-'));
  const index = Object.keys(sources).map(id => ({
    id,
    actions: id.startsWith('auth-') ? ['proof'] : [],
  }));
  await writeFile(join(dir, 'index.json'), JSON.stringify(index));
  for (const [id, records] of Object.entries(sources)) {
    await writeFile(join(dir, `${id}.json`), JSON.stringify({ records }));
  }

  const feeds = await openFeeds(0, { dataDir: dir, reload });
  const feedsOrigin = `http://127.0.0.1:${feeds.address().port}`;
  const recovery = await openRecovery({ feedsOrigin, clock, stateFile });
  const base = `http://127.0.0.1:${recovery.server.address().port}`;

  const call = async (method, path, body) => {
    const reply = await fetch(base + path, {
      method,
      headers: body === undefined ? { accept: 'application/json' } : { accept: 'application/json', 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: reply.status, body: await reply.json() };
  };

  t.after(async () => {
    await new Promise(resolve => recovery.server.close(resolve));
    await new Promise(resolve => feeds.close(resolve));
    await rm(dir, { recursive: true, force: true });
  });

  // 演练资料源只在只读接口上运行；这里模拟资料方追加一条记录。
  const append = async (source, record) => {
    const file = join(dir, `${source}.json`);
    const data = JSON.parse(await readFile(file, 'utf8'));
    data.records.push(record);
    await writeFile(file, JSON.stringify(data));
    return record;
  };

  return {
    recovery,
    feeds,
    feedsOrigin,
    clock,
    dir,
    append,
    get: path => call('GET', path),
    post: (path, body = {}) => call('POST', path, body),

    async open(account = 'mr-4', credential = 'auth-replacement') {
      return call('POST', '/recoveries', { account, credential });
    },
    async challenge(recoveryId, purpose = 'possession') {
      const { body } = await call('POST', `/recoveries/${recoveryId}/challenge`, { purpose });
      return body.challenge;
    },
    // 演练认证器签认挑战；由申请者把结果转交给恢复服务。
    async sign(source, challenge) {
      const { body } = await this.rawProof(source, challenge.id, challenge.context);
      return body;
    },
    async possession(recoveryId) {
      const challenge = await this.challenge(recoveryId);
      const proof = await this.sign('auth-replacement', challenge);
      return call('POST', `/recoveries/${recoveryId}/possession`, { challenge: challenge.id, proof });
    },
    async witness(recoveryId, source, record) {
      return call('POST', `/recoveries/${recoveryId}/witnesses`, { source, record });
    },
    async evaluate(recoveryId) {
      return call('POST', `/recoveries/${recoveryId}/evaluate`);
    },
    async reenroll(recoveryId, source = 'auth-replacement') {
      const challenge = await this.challenge(recoveryId, 'reauthenticate');
      const proof = await this.sign(source, challenge);
      return call('POST', `/recoveries/${recoveryId}/reenroll`, { challenge: challenge.id, proof });
    },
    async restore(recoveryId) {
      return call('POST', `/recoveries/${recoveryId}/restore`);
    },
    // 本人中止：先取挑战，由原凭据签认后交回。
    async withdraw(account = 'mr-4', source = 'auth-original', reason = null) {
      const { body } = await call('POST', `/accounts/${account}/withdraw/challenge`, {});
      if (!body.challenge) return { status: 0, body };
      const proof = await this.sign(source, body.challenge);
      return call('POST', `/accounts/${account}/withdraw`, {
        challenge: body.challenge.id,
        proof,
        ...(reason ? { reason } : {}),
      });
    },
    // 直接向演练认证器索取挑战响应，用于验证绑定关系。
    async rawProof(source, challenge, context) {
      const reply = await fetch(`${feedsOrigin}/sources/${source}/proof`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ challenge, context }),
      });
      return { status: reply.status, body: await reply.json() };
    },
    // 把一轮申请推进到“两条独立证明 + 持有证明 + 新认证”全部成立。
    async complete(recoveryId) {
      await this.possession(recoveryId);
      await this.witness(recoveryId, 'contacts', 'corp-1');
      await this.witness(recoveryId, 'shift', 'shift-2');
      const evaluated = await this.evaluate(recoveryId);
      const reenrolled = await this.reenroll(recoveryId);
      return { evaluated, reenrolled };
    },
  };
}
