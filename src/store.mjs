// 恢复服务的内部状态。资料源只读，这里保存服务自己产生的挑战、持有证明、
// 支持台核对、恢复请求、中止与冻结指令。状态可写入本地文件，便于重启后由
// 支持台接着办理。
//
// 持久化是尽力而为：写入失败只记录告警，不阻断内存中的办理。

import { readFile, rename, writeFile } from 'node:fs/promises';

const COLLECTIONS = ['recoveries', 'challenges', 'suspensions', 'freezes'];

export class Store {
  constructor({ file = null, now = () => new Date().toISOString() } = {}) {
    this.file = file;
    this.clock = now;
    this.recoveries = new Map();
    this.challenges = new Map();
    this.suspensions = new Map(); // account -> 中止记录
    this.freezes = new Map(); // account -> 冻结指令
    this.alerts = [];
    this.sequence = 0;
  }

  async load() {
    if (!this.file) return this;
    try {
      const data = JSON.parse(await readFile(this.file, 'utf8'));
      for (const key of COLLECTIONS) {
        for (const [id, value] of data[key] ?? []) this[key].set(id, value);
      }
      this.alerts = data.alerts ?? [];
      this.sequence = data.sequence ?? 0;
    } catch (error) {
      if (error.code !== 'ENOENT') this.#warn(`无法读取状态文件：${error.message}`);
    }
    return this;
  }

  #warn(message) {
    this.alerts.push({ at: this.timestamp(), message });
    if (this.alerts.length > 100) this.alerts.shift();
  }

  async save() {
    if (!this.file) return;
    const data = { sequence: this.sequence, alerts: this.alerts };
    for (const key of COLLECTIONS) data[key] = [...this[key]];
    const temporary = `${this.file}.tmp`;
    try {
      await writeFile(temporary, JSON.stringify(data, null, 2));
      await rename(temporary, this.file);
    } catch (error) {
      this.#warn(`无法保存状态文件：${error.message}`);
    }
  }

  timestamp() {
    return this.clock();
  }

  nextId(prefix) {
    this.sequence += 1;
    return `${prefix}-${this.sequence}`;
  }

  // 同一账号 + 同一候选密钥只能有一轮进行中的申请。改用另一把密钥时
  // 会开启新的一轮，两轮各自保留办理经过。
  async createRecovery({ account, credential, requestRef, source }) {
    for (const existing of this.recoveries.values()) {
      if (existing.account === account && existing.credential === credential) {
        throw Object.assign(new Error('该候选密钥已经有一轮恢复申请'), {
          status: 409,
          recoveryId: existing.id,
          state: existing.state,
        });
      }
    }
    const now = this.timestamp();
    const recovery = {
      id: this.nextId('recovery'),
      account,
      credential,
      requestRef,
      source,
      state: 'collecting',
      createdAt: now,
      updatedAt: now,
      challengeId: null,
      possession: null,
      reauthenticated: false,
      authFailure: null,
      verification: null,
      invitation: null,
      suspension: null,
      displacedBy: null,
      history: [{ at: now, event: 'opened' }],
    };
    this.recoveries.set(recovery.id, recovery);
    await this.save();
    return recovery;
  }

  getRecovery(id) {
    return this.recoveries.get(id) ?? null;
  }

  async updateRecovery(id, change, event, detail = null) {
    const recovery = this.getRecovery(id);
    if (!recovery) throw Object.assign(new Error('没有此恢复申请'), { status: 404 });
    Object.assign(recovery, change);
    recovery.updatedAt = this.timestamp();
    recovery.history.push({ at: recovery.updatedAt, event, ...(detail ? { detail } : {}) });
    await this.save();
    return recovery;
  }

  async issueChallenge({ account, credential, purpose, recoveryId = null, context }) {
    const challenge = {
      id: this.nextId('challenge'),
      account,
      credential,
      purpose,
      recoveryId,
      context,
      issuedAt: this.timestamp(),
      usedAt: null,
    };
    this.challenges.set(challenge.id, challenge);
    await this.save();
    return challenge;
  }

  async consumeChallenge(id, { account, credential, purpose }) {
    const challenge = this.challenges.get(id);
    if (!challenge) throw Object.assign(new Error('没有此挑战'), { status: 404 });
    if (challenge.account !== account || challenge.credential !== credential) {
      throw Object.assign(new Error('该挑战不属于当前申请'), { status: 400 });
    }
    if (purpose && challenge.purpose !== purpose) {
      throw Object.assign(new Error('该挑战用途不符'), { status: 400 });
    }
    if (challenge.usedAt) throw Object.assign(new Error('该挑战已被使用'), { status: 409 });
    challenge.usedAt = this.timestamp();
    await this.save();
    return challenge;
  }

  async suspend(account, suspension) {
    this.suspensions.set(account, suspension);
    for (const recovery of this.recoveries.values()) {
      if (recovery.account !== account) continue;
      if (recovery.state === 'collecting' || recovery.state === 'verified' || recovery.state === 'enrolled' || recovery.state === 'restored') {
        recovery.state = 'suspended';
        recovery.suspension = suspension;
        recovery.updatedAt = suspension.at;
        recovery.history.push({ at: suspension.at, event: 'suspended', detail: suspension.reason });
      }
    }
    await this.save();
    return suspension;
  }

  suspensionFor(account) {
    return this.suspensions.get(account) ?? null;
  }

  async freeze(account, instruction) {
    this.freezes.set(account, instruction);
    for (const recovery of this.recoveries.values()) {
      if (recovery.account !== account) continue;
      if (recovery.state === 'restored') {
        recovery.state = 'suspended';
        recovery.suspension = {
          account,
          reason: '收到新的冻结指令',
          by: instruction.by ?? null,
          at: instruction.at,
        };
        recovery.updatedAt = instruction.at;
        recovery.history.push({ at: instruction.at, event: 'frozen-after-restore' });
      }
    }
    await this.save();
    return instruction;
  }

  freezeFor(account) {
    return this.freezes.get(account) ?? null;
  }

  // 同一账号只保留一组生效的恢复凭据。新的一轮生效时，其余已核对或已
  // 再次认证的申请被替代；它们各自的办理经过仍然保留，可供支持台查询。
  async displaceOthers(account, winnerId, when) {
    for (const recovery of this.recoveries.values()) {
      if (recovery.account !== account || recovery.id === winnerId) continue;
      if (['verified', 'enrolled', 'restored'].includes(recovery.state)) {
        this.#displace(recovery, winnerId, when);
      }
    }
    await this.save();
  }

  // 申请者改用另一把新密钥时，此前仍在进行的申请不再代表本轮意向。
  async displaceOpen(account, winnerId, when) {
    for (const recovery of this.recoveries.values()) {
      if (recovery.account !== account || recovery.id === winnerId) continue;
      if (['collecting', 'verified', 'enrolled'].includes(recovery.state)) {
        this.#displace(recovery, winnerId, when);
      }
    }
    await this.save();
  }

  #displace(recovery, winnerId, when) {
    recovery.state = 'displaced';
    recovery.displacedBy = winnerId;
    recovery.invitation = null;
    recovery.updatedAt = when;
    recovery.history.push({ at: when, event: 'displaced', detail: winnerId });
  }

  recoveriesFor(account) {
    return [...this.recoveries.values()].filter(recovery => recovery.account === account);
  }

  allRecoveries() {
    return [...this.recoveries.values()];
  }
}

export const CLOSED = new Set(['withdrawn', 'displaced', 'suspended', 'failed', 'invalidated']);
