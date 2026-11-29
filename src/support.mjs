// 支持台的办理流程。
//
// - contacts 与 shift 是两套独立登记的联络系统，各自提供一种证明；
//   同一个人即使两边都有账号，也只能贡献一条独立证明。
// - 每一次核对都绑定到具体的“申请编号 + 候选密钥 + 证明记录”。改用另一把
//   密钥或另一轮申请时，之前的核对不会自动沿用。
// - 资料源是权威的：撤回、更新都会在重新评估时反映出来。
// - 冻结指令可以晚于核对到达；晚到的冻结指令优先于已经发出的恢复邀请。

import { checkWitness, findDirectoryEntry } from './witnesses.mjs';
import { activeWitnesses, assessRecovery, describeAccount, REQUIRED_SOURCES } from './recovery.mjs';
import { findCredentialRegistration, loadEvidence } from './evidence.mjs';
import { ProofError, proofContext } from './proof.mjs';
import { credentialRisk } from './security.mjs';

const CLOSED = new Set(['withdrawn', 'displaced', 'suspended', 'failed', 'invalidated']);
const RANK = { restored: 3, enrolled: 2, verified: 1 };

export class SupportDesk {
  constructor({ client, store, authenticator, clock = () => new Date().toISOString() }) {
    this.client = client;
    this.store = store;
    this.authenticator = authenticator;
    this.clock = clock;
  }

  async evidence() {
    const index = await this.client.index();
    const listed = Array.isArray(index) ? index.map(entry => entry.id).filter(Boolean) : [];
    return loadEvidence(this.client, [...new Set([...REQUIRED_SOURCES, ...listed])]);
  }

  // 开启一轮恢复申请。只登记意向，不产生任何凭据。
  async open({ account, credential }) {
    const evidence = await this.evidence();
    const subject = describeAccount(evidence, account);
    if (!subject) throw bad('申请账号不在商户登记中', 404);
    if (!subject.originalCredential) throw bad('申请账号没有可遗失的原凭据登记', 409);
    const risk = credentialRisk(evidence.security, {
      account,
      credential: subject.originalCredential,
    });
    if (!risk.frozen) throw bad('原凭据尚未报告遗失，不需要账号恢复', 409);
    if (credential === subject.originalCredential) {
      throw bad('候选密钥不能是已经遗失的原凭据', 409);
    }

    const existing = this.store.recoveriesFor(account).find(
      entry => entry.credential === credential,
    );
    if (existing) {
      throw bad('该候选密钥已经有一轮恢复申请', 409, { recoveryId: existing.id, state: existing.state });
    }
    const registration = findCredentialRegistration(evidence, credential);
    if (!registration) throw bad('该候选密钥没有演练登记报文', 404);
    const recovery = await this.store.createRecovery({
      account,
      credential,
      requestRef: findRequestRef(evidence, credential),
      source: registration.source,
    });
    // 改用另一把新密钥时，同一账号此前仍在进行的一轮不再代表申请者；
    // 它的办理经过保留，但不会被激活成第二组恢复凭据。
    await this.store.displaceOpen(account, recovery.id, recovery.createdAt);
    return { recovery, risk };
  }

  // 发出挑战。挑战只属于这一轮申请与这把候选密钥，业务上下文由服务固定，
  // 并包含硬件提供方的登记编号：签认覆盖的是哪次登记也随之确定。
  async challenge({ recoveryId, purpose = 'possession' }) {
    const recovery = this.require(recoveryId);
    if (CLOSED.has(recovery.state)) throw bad('该轮申请已不再进行', 409);
    const evidence = await this.evidence();
    const registration = findCredentialRegistration(evidence, recovery.credential);
    if (!registration) throw bad('候选密钥没有演练登记报文', 404);
    const context = proofContext({
      recoveryId,
      credential: recovery.credential,
      purpose,
      registration: registration.record.id ?? null,
    });
    return this.store.issueChallenge({
      account: recovery.account,
      credential: recovery.credential,
      purpose,
      recoveryId,
      registration: registration.record.id ?? null,
      context,
    });
  }

  // 提交新密钥的持有证明。旧挑战一经使用即作废。
  async presentPossession({ recoveryId, challengeId, proof: envelope }) {
    const recovery = this.require(recoveryId);
    if (CLOSED.has(recovery.state)) throw bad('该轮申请已不再进行', 409);
    const evidence = await this.evidence();
    const registration = findCredentialRegistration(evidence, recovery.credential);
    if (!registration) throw bad('候选密钥没有演练登记报文', 404);
    if (registration.record.request && registration.record.request !== recovery.requestRef) {
      throw bad('该登记报文属于另一轮恢复申请', 409);
    }
    const challenge = await this.store.consumeChallenge(challengeId, {
      account: recovery.account,
      credential: recovery.credential,
      purpose: 'possession',
    });
    if (challenge.registration && challenge.registration !== (registration.record.id ?? null)) {
      throw bad('挑战对应的登记报文已经变化', 409);
    }
    const proof = await this.authenticator.verify({
      source: registration.source,
      envelope,
      challenge: challenge.id,
      context: challenge.context,
      secrets: { registration: registration.record.id ?? null },
    });
    // 持有证明只证明控制这把密钥。签认里的 userVerified 是演练认证器对
    // 本次交互给出的用户验证结果，单独记录，不能替代两条证明或再次认证。
    await this.store.updateRecovery(
      recoveryId,
      {
        possession: {
          ...proof,
          registration: registration.record.id ?? null,
          registeredUserVerified: registration.record.userVerified === true,
        },
      },
      'possession',
    );
    return proof;
  }

  // 支持台核对一条证明。核对者按 directory 的登记资格与自然人判断。
  async witness({ recoveryId, source, recordId }) {
    const recovery = this.require(recoveryId);
    if (source !== 'contacts' && source !== 'shift') {
      throw bad('证明来源只能是 contacts 或 shift', 400);
    }
    const role = source === 'contacts' ? 'company-contact' : 'duty-lead';
    const evidence = await this.evidence();
    const record = activeWitnesses(evidence[source]).find(entry => entry.id === recordId);
    if (!record) throw bad('没有找到该证明记录，或它已被撤回', 404);
    const applicant = findDirectoryEntry(evidence.directory, recovery.account);
    const check = checkWitness({
      witness: record,
      role,
      directoryRecords: evidence.directory,
      credential: recovery.credential,
      requestId: recovery.requestRef,
      account: recovery.account,
      applicantPerson: applicant?.person ?? null,
    });
    const field = source === 'contacts' ? 'contactCheck' : 'shiftCheck';
    await this.store.updateRecovery(
      recoveryId,
      { [field]: { ...check, checkedAt: this.clock() } },
      'witness-checked',
      recordId,
    );
    return check;
  }

  // 重新评估本轮。两条独立证明与新密钥持有证明同时成立才进入待交回状态。
  async evaluate(recoveryId) {
    const recovery = this.require(recoveryId);
    if (CLOSED.has(recovery.state)) {
      return {
        ready: false,
        closed: true,
        state: recovery.state,
        missing: ['该轮申请已不再进行'],
        verification: recovery.verification ?? null,
      };
    }
    const evidence = await this.evidence();
    // 支持台只对自己逐个核对过的记录负责。没有核对过的证词不会因为
    // 资料源里存在就自动算数；改用另一把密钥或另一轮申请也不会沿用。
    const contactIds = recovery.contactCheck ? [recovery.contactCheck.record] : [];
    const shiftIds = recovery.shiftCheck ? [recovery.shiftCheck.record] : [];
    const assessment = assessRecovery({
      evidence,
      account: recovery.account,
      credential: recovery.credential,
      requestId: recovery.requestRef,
      onlyRecords: { contacts: contactIds, shifts: shiftIds },
    });
    const verification = assessment.verification;
    // 有效的冻结指令使本轮不能再取得或保留恢复邀请。
    const freeze = this.store.freezeFor(recovery.account);
    const frozen = freeze !== null;
    // 持有新密钥只证明控制这把密钥，所以这里只要求“有持有证明”；
    // 用户验证要另外通过 reauthenticate 完成。
    const possession = Boolean(recovery.possession);
    if (frozen || !verification.satisfied || !possession) {
      const missing = [
        ...(frozen ? ['已收到有效冻结指令，不能取得恢复邀请'] : []),
        ...verification.missing,
        ...(possession ? [] : ['还没有新密钥的持有证明']),
      ];
      // 资料源更新或撤回了一条证明：已经发出的邀请随之失效，
      // 已经交回的凭据退回未完成，而不是默认沿用旧核对。
      const demoted = RANK[recovery.state] ? 'invalidated' : 'collecting';
      await this.store.updateRecovery(
        recoveryId,
        {
          verification,
          state: demoted,
          invitation: null,
          suspension: recovery.suspension ?? null,
        },
        demoted === 'invalidated' ? 'evidence-withdrawn' : 'incomplete',
        missing,
      );
      return { ready: false, missing, verification, possession };
    }
    const now = this.clock();
    const invitation = recovery.invitation ?? { id: `invitation-${recovery.id}`, issuedAt: now, expiresAt: null };
    const nextState = RANK[recovery.state] ? recovery.state : 'verified';
    await this.store.updateRecovery(recoveryId, { verification, state: nextState, invitation }, 'verified');
    return { ready: true, verification, possession, invitation };
  }

  // 仅登记：用新密钥再次认证后交回账号身份，但不恢复商户管理动作。
  async reauthenticate({ recoveryId, challengeId, proof: envelope }) {
    const recovery = this.require(recoveryId);
    if (CLOSED.has(recovery.state)) throw bad('该轮申请已不再进行', 409);
    const evaluation = await this.evaluate(recoveryId);
    if (!evaluation.ready) throw bad('恢复核对尚未完成', 409, evaluation.missing);
    const evidence = await this.evidence();
    const registration = findCredentialRegistration(evidence, recovery.credential);
    if (!registration) throw bad('候选密钥没有演练登记报文', 404);
    const challenge = await this.store.consumeChallenge(challengeId, {
      account: recovery.account,
      credential: recovery.credential,
      purpose: 'reauthenticate',
    });
    let proof;
    try {
      proof = await this.authenticator.verify({
        source: registration.source,
        envelope,
        challenge: challenge.id,
        context: challenge.context,
        secrets: { registration: registration.record.id ?? null },
      });
    } catch (error) {
      await this.store.updateRecovery(
        recoveryId,
        {
          authFailure: '新认证失败',
          reauthenticated: false,
          state: recovery.state === 'enrolled' ? 'verified' : recovery.state,
        },
        'reauthenticate-failed',
      );
      throw error;
    }
    if (!proof.userVerified) {
      await this.store.updateRecovery(
        recoveryId,
        {
          authFailure: '新认证失败',
          reauthenticated: false,
          state: recovery.state === 'enrolled' ? 'verified' : recovery.state,
        },
        'reauthenticate-failed',
      );
      throw bad('新密钥再次认证未通过用户验证', 403);
    }
    const restoredOther = this.store
      .recoveriesFor(recovery.account)
      .find(entry => entry.id !== recoveryId && entry.state === 'restored');
    if (restoredOther) {
      await this.store.updateRecovery(
        recoveryId,
        { state: 'displaced', displacedBy: restoredOther.id, invitation: null },
        'blocked-by-active-credential',
      );
      throw bad('该账号已经有一组生效的恢复凭据，本轮不能同时生效', 409);
    }
    // 已经交回完整权限的一轮再次认证后仍保持已交回，不会因认证动作降级。
    const nextState = recovery.state === 'restored' ? 'restored' : 'enrolled';
    await this.store.updateRecovery(
      recoveryId,
      { reauthenticated: true, state: nextState },
      'reauthenticated',
    );
    return proof;
  }

  // 完整恢复：两条独立证明、持有证明、新认证都成立，且核对之后没有新的
  // 冻结指令、也没有被本人中止时，才恢复原来的商户管理动作。
  async restore({ recoveryId }) {
    const recovery = this.require(recoveryId);
    if (CLOSED.has(recovery.state)) throw bad('该轮申请已不再进行', 409);
    if (!recovery.reauthenticated) throw bad('还需要用新密钥完成一次用户验证', 409);
    const evidence = await this.evidence();
    // 冻结指令优先于已发出的恢复邀请：先于评估检查，避免评估重新发放邀请。
    const freeze = this.store.freezeFor(recovery.account);
    if (freeze) {
      await this.store.updateRecovery(
        recoveryId,
        { state: 'suspended', invitation: null, suspension: { ...freeze, reason: '有效的冻结指令' } },
        'blocked-by-freeze',
      );
      throw bad('核对之后到达了有效的冻结指令，不能取回原高风险权限', 409);
    }
    const evaluation = await this.evaluate(recoveryId);
    if (!evaluation.ready) throw bad('恢复核对尚未完成', 409, evaluation.missing);

    const subject = describeAccount(evidence, recovery.account);
    const risk = credentialRisk(evidence.security, {
      account: recovery.account,
      credential: subject?.originalCredential ?? null,
    });
    if (!risk.frozen) throw bad('原凭据未被报告遗失', 409);

    const suspension = this.store.suspensionFor(recovery.account);
    if (suspension) {
      await this.store.updateRecovery(
        recoveryId,
        { state: 'suspended', suspension },
        'blocked-by-suspension',
      );
      throw bad('本轮恢复已被中止', 409);
    }

    const now = this.clock();
    await this.store.displaceOthers(recovery.account, recoveryId, now);
    await this.store.updateRecovery(recoveryId, { state: 'restored', restoredAt: now }, 'restored');
    return { restored: true, restoredAt: now, invitation: recovery.invitation };
  }

  // 本人中止。必须用原凭据完成一次挑战响应；原密钥确认失窃后，
  // 仅凭它不能取消冻结，也不能成为重新开通的证据。
  async withdraw({ account, challengeId, reason = null, proof: envelope = null }) {
    const evidence = await this.evidence();
    const subject = describeAccount(evidence, account);
    if (!subject) throw bad('没有此商户账号', 404);
    const original = subject.originalCredential;
    if (!original) throw bad('该账号没有原凭据登记', 409);

    const risk = credentialRisk(evidence.security, { account, credential: original });
    if (!risk.lost) throw bad('原凭据未被报告遗失，没有可中止的恢复', 409);
    if (risk.stolen) {
      throw bad('原密钥已确认失窃，仅凭它不能取消冻结，也不能作为重新开通的证据', 403);
    }

    if (typeof challengeId !== 'string' || !challengeId) {
      throw bad('中止需要先取得并完成一次挑战', 400);
    }
    // 能使用原密钥的本人：由演练认证器对本次挑战签名，服务验真后才接受。
    const challenge = await this.store.consumeChallenge(challengeId, {
      account,
      credential: original,
      purpose: 'withdraw',
    });
    const proof = await this.authenticator.verify({
      source: original,
      envelope,
      challenge: challenge.id,
      context: challenge.context,
    });
    if (!proof.userVerified) {
      throw bad('原密钥使用者验证未通过，不能提出中止', 403);
    }

    const now = this.clock();
    const suspension = {
      account,
      reason: reason ?? '本人提出中止',
      by: 'manager',
      credential: original,
      at: now,
    };
    await this.store.suspend(account, suspension);
    return suspension;
  }

  // 本人中止前先取挑战。挑战绑定原凭据与中止用途，由演练认证器签认后交回。
  async withdrawalChallenge({ account }) {
    const evidence = await this.evidence();
    const subject = describeAccount(evidence, account);
    if (!subject) throw bad('没有此商户账号', 404);
    const original = subject.originalCredential;
    if (!original) throw bad('该账号没有原凭据登记', 409);
    const risk = credentialRisk(evidence.security, { account, credential: original });
    if (!risk.lost) throw bad('原凭据未被报告遗失，没有可中止的恢复', 409);
    if (risk.stolen) {
      throw bad('原密钥已确认失窃，仅凭它不能取消冻结，也不能作为重新开通的证据', 403);
    }
    return this.store.issueChallenge({
      account,
      credential: original,
      purpose: 'withdraw',
      recoveryId: null,
      context: proofContext({ recoveryId: null, credential: original, purpose: 'withdraw' }),
    });
  }

  // 风控冻结指令。可以在核对之后送达。
  async freeze({ account, reason }) {
    const evidence = await this.evidence();
    if (!describeAccount(evidence, account)) throw bad('没有此商户账号', 404);
    const now = this.clock();
    const instruction = { account, reason: reason ?? '风控冻结', at: now, by: 'risk' };
    await this.store.freeze(account, instruction);
    return instruction;
  }

  // 支持台接手：某账号全部办理经过，包含每次核对、邀请与告警。
  async handoff(account) {
    return {
      account,
      recoveries: this.store.recoveriesFor(account).map(recovery => ({
        id: recovery.id,
        credential: recovery.credential,
        requestRef: recovery.requestRef,
        state: recovery.state,
        createdAt: recovery.createdAt,
        updatedAt: recovery.updatedAt,
        possession: recovery.possession
          ? {
              source: recovery.possession.source,
              userVerified: recovery.possession.userVerified,
              registeredUserVerified: recovery.possession.registeredUserVerified,
            }
          : null,
        contactCheck: recovery.contactCheck ?? null,
        shiftCheck: recovery.shiftCheck ?? null,
        verification: recovery.verification ?? null,
        invitation: recovery.invitation ?? null,
        suspension: recovery.suspension ?? null,
        authFailure: recovery.authFailure ?? null,
        reauthenticated: recovery.reauthenticated === true,
        history: recovery.history,
      })),
    };
  }

  require(recoveryId) {
    const recovery = this.store.getRecovery(recoveryId);
    if (!recovery) throw bad('没有此恢复申请', 404);
    return recovery;
  }
}

function bad(message, status = 400, details = undefined) {
  return Object.assign(new Error(message), { status, details });
}

function findRequestRef(evidence, credential) {
  for (const source of ['contacts', 'shift']) {
    for (const record of evidence[source] ?? []) {
      if (!record.retracts && record.credential === credential && record.request) {
        return record.request;
      }
    }
  }
  const registration = findCredentialRegistration(evidence, credential);
  return registration?.record.request ?? credential;
}

export { ProofError };
