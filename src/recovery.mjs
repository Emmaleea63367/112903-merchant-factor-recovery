// 恢复判定的主流程。把资料源、两条独立证明、持有证明与冻结指令
// 汇成一份可供支持台接手的结果，同时给出经理通过当前身份可做的事。
//
// 判定本身只读资料源；服务自己登记的状态（挑战、持有证明、中止、冻结）
// 在服务层叠加。每一轮申请按“申请账号 + 候选密钥 + 申请编号”分开办理，
// 重叠的申请各自保留办理经过，但同一账号只会有一组生效的恢复凭据。

import { loadEvidence, registrationUserVerified } from './evidence.mjs';
import { foldTestimony } from './testimony.mjs';
import { assessOperations, summarizeOperations } from './operations.mjs';
import { credentialRisk } from './security.mjs';
import {
  assessIndependence,
  checkWitness,
  emptyWitnessCheck,
  findDirectoryEntry,
} from './witnesses.mjs';
import { scopeStatus } from './work.mjs';
import { parseInstant } from './time.mjs';

export const REQUIRED_SOURCES = ['directory', 'contacts', 'shift', 'security', 'operations'];

// 由 directory 描述申请账号：商户、原凭据、已核对自然人。
export function describeAccount(evidence, account) {
  const record = evidence.directory.find(entry => entry.account === account);
  if (!record) return null;
  return {
    account,
    merchant: record.merchant ?? null,
    person: record.person ?? null,
    originalCredential: record.credential ?? null,
  };
}

// 找出所有“候选密钥 → 申请编号”的线索，来源可以是证词、值班回执或登记报文。
// 这条线索只用于确定要核对哪些申请，不构成任何证明。
export function candidateLeads(evidence, account = null) {
  const leads = new Map();
  const note = (credential, requestId, source, recordAccount) => {
    if (typeof credential !== 'string' || !credential) return;
    if (!leads.has(credential)) leads.set(credential, { requests: new Set(), account: null, sources: [] });
    const lead = leads.get(credential);
    if (requestId) lead.requests.add(requestId);
    if (recordAccount && !lead.account) lead.account = recordAccount;
    if (source && !lead.sources.includes(source)) lead.sources.push(source);
  };
  for (const record of evidence.contacts) {
    if (record.retracts) continue;
    note(record.credential, record.request, 'contacts', record.account);
  }
  for (const record of evidence.shift) {
    if (record.retracts) continue;
    note(record.credential, record.request, 'shift', record.account);
  }
  for (const source of Object.keys(evidence)) {
    if (!source.startsWith('auth-') || source === 'auth-original') continue;
    for (const record of evidence[source] ?? []) {
      note(record.credential ?? source, record.request, source, record.account);
    }
  }
  if (!account) return leads;
  return new Map([...leads].filter(([, lead]) => lead.account === account));
}

// 当前有效的证词：撤回只影响指向的那条，更新只替换同一证明的旧版本。
export function activeWitnesses(records) {
  return foldTestimony(records).active;
}

function latestWitness(records, filter) {
  return (
    [...records]
      .filter(filter)
      .sort((a, b) => {
        const at = parseInstant(a.at);
        const bt = parseInstant(b.at);
        if (at === bt) return (a._order ?? 0) - (b._order ?? 0);
        if (at === null) return bt === null ? 0 : 1;
        if (bt === null) return -1;
        return at - bt;
      })
      .at(-1) ?? null
  );
}

// 对一轮申请做完整核对。
// requestId：资料源里的申请编号；credential：候选密钥。
//
// 两条证明各自可以有多条候选记录（例如值班回执由两位负责人分别给出）。
// 每条候选都单独核对，最后由 assessIndependence 选出一对由不同自然人给出、
// 且都针对本轮申请与本把密钥的证明。
// onlyRecords 限定只核对支持台已登记过的证明记录编号。支持台的核对是
// 逐个记录进行的，不会自动扩散到同一来源里别的证词；为 null 时扫描
// 资料源里所有针对本轮申请与本把密钥的证词（用于支持台接手查询）。
export function assessRecovery({
  evidence,
  account,
  credential,
  requestId = credential,
  onlyRecords = null,
}) {
  const subject = describeAccount(evidence, account);
  if (!subject) {
    return {
      account,
      credential,
      request: requestId,
      error: '申请账号不在商户登记中',
      verification: { satisfied: false, independentCount: 0, missing: ['申请账号不在商户登记中'] },
    };
  }
  const risk = credentialRisk(evidence.security, {
    account,
    credential: subject.originalCredential,
  });
  const applicant = findDirectoryEntry(evidence.directory, account);

  const scoped = (pool, role, allowedIds) =>
    activeWitnesses(pool)
      .filter(record => !allowedIds || allowedIds.includes(record.id))
      .filter(record => record.request === requestId && record.credential === credential)
      .map(record =>
        checkWitness({
          witness: record,
          role,
          directoryRecords: evidence.directory,
          credential,
          requestId,
          account,
          applicantPerson: applicant?.person ?? null,
        }),
      );

  const contactChecks = scoped(
    evidence.contacts,
    'company-contact',
    onlyRecords ? onlyRecords.contacts ?? [] : null,
  );
  const shiftChecks = scoped(
    evidence.shift,
    'duty-lead',
    onlyRecords ? onlyRecords.shifts ?? [] : null,
  );
  const verification = assessIndependence(contactChecks, shiftChecks, { requestId, credential });
  if (!contactChecks.length) {
    contactChecks.push(emptyWitnessCheck('company-contact', '还没有针对本轮申请的工商联络证明'));
  }
  if (!shiftChecks.length) {
    shiftChecks.push(emptyWitnessCheck('duty-lead', '还没有针对本轮申请的值班负责人证明'));
  }

  // 本轮最新的证明时刻，用于判断冻结指令是在核对之前还是之后到达。
  const witnessTimes = [...contactChecks, ...shiftChecks]
    .map(check => check.at)
    .filter(at => at !== null)
    .sort((a, b) => a - b);
  const verifiedAt = witnessTimes.at(-1) ?? null;

  return {
    account,
    credential,
    request: requestId,
    merchant: subject.merchant,
    risk: {
      lost: risk.lost,
      stolen: risk.stolen,
      lostAt: risk.lostAt === null ? null : new Date(risk.lostAt).toISOString(),
      stolenAt: risk.stolenAt === null ? null : new Date(risk.stolenAt).toISOString(),
    },
    registration: registrationUserVerified(evidence, credential),
    verifiedAt: verifiedAt === null ? null : new Date(verifiedAt).toISOString(),
    verification,
    contactChecks,
    shiftChecks,
    contact: verification.contact,
    shift: verification.shift,
  };
}

// 原凭据的风险与冻结状态。账号一旦报告遗失即冻结；确认失窃只会加强结论。
export function freezeState(evidence, account) {
  const subject = describeAccount(evidence, account);
  const risk = credentialRisk(evidence.security, {
    account,
    credential: subject?.originalCredential ?? null,
  });
  return {
    lost: risk.lost,
    stolen: risk.stolen,
    frozen: risk.frozen,
    lostAt: risk.lostAt === null ? null : new Date(risk.lostAt).toISOString(),
    stolenAt: risk.stolenAt === null ? null : new Date(risk.stolenAt).toISOString(),
    originalCredential: subject?.originalCredential ?? null,
  };
}

// 同一账号只允许一组生效的恢复凭据。已交回（restored）优先，其次已用新
// 密钥再次认证（enrolled）。多轮同时到达生效状态时按开启时间取最新的一轮，
// 其余轮次保留办理经过但标记为被替代。
const ACTIVATION_RANK = { restored: 3, enrolled: 2 };

function resolveActive(entries) {
  const capable = entries.filter(entry => ACTIVATION_RANK[entry.state]);
  const winner =
    [...capable].sort((a, b) => {
      const rank = ACTIVATION_RANK[b.state] - ACTIVATION_RANK[a.state];
      if (rank) return rank;
      return (parseInstant(b.openedAt) ?? 0) - (parseInstant(a.openedAt) ?? 0);
    })[0] ?? null;
  return entries.map(entry => {
    if (entry === winner) return { ...entry, active: true, displacedBy: null };
    if (ACTIVATION_RANK[entry.state]) {
      return { ...entry, active: false, state: 'displaced', displacedBy: winner?.id ?? null };
    }
    return { ...entry, active: false };
  });
}

const OPEN_STATES = new Set(['collecting', 'verified']);
const INVALID_STATES = new Set(['displaced', 'suspended', 'withdrawn', 'failed', 'invalidated']);

function roundKey(requestRef, credential) {
  return `${requestRef}::${credential}`;
}

// 支持台已经逐条核对过的证明记录。只要这一轮是服务登记过的申请，就只认
// 支持台核对过的记录；一条都没核对时返回空列表，资料源里的证词不会自动算数。
// 服务没有登记过的轮次（例如服务重启前的案件）返回 null，按资料源里所有
// 针对本轮申请的证词核对，供支持台接手查询。
function checkedRecords(recovery) {
  if (!recovery) return null;
  return {
    contacts: recovery.contactCheck?.record ? [recovery.contactCheck.record] : [],
    shifts: recovery.shiftCheck?.record ? [recovery.shiftCheck.record] : [],
  };
}

// 从资料源和本地状态拼出某账号的各轮恢复申请。
// 资料源里的申请（由证词和登记报文指向）即使用户没有在服务里登记过，
// 也会出现在结果中，支持台因此能接手服务重启前中断的案件。
export function recoveryRounds({ evidence, account, storeRecoveries = [] }) {
  const rounds = new Map();

  for (const [credential, lead] of candidateLeads(evidence, account)) {
    const requests = lead.requests.size ? [...lead.requests] : [credential];
    for (const requestRef of requests) {
      const key = roundKey(requestRef, credential);
      if (rounds.has(key)) continue;
      const assessment = assessRecovery({ evidence, account, credential, requestId: requestRef });
      rounds.set(key, {
        key,
        id: null,
        requestRef,
        credential,
        source: assessment.registration?.source ?? lead.sources[0] ?? null,
        assessment,
        store: null,
      });
    }
  }

  for (const recovery of storeRecoveries) {
    if (recovery.account !== account) continue;
    const key = roundKey(recovery.requestRef ?? recovery.credential, recovery.credential);
    const existing = rounds.get(key);
    const checked = checkedRecords(recovery);
    const assessment = assessRecovery({
      evidence,
      account,
      credential: recovery.credential,
      requestId: recovery.requestRef ?? recovery.credential,
      onlyRecords: checked,
    });
    if (existing) {
      existing.id = recovery.id;
      existing.assessment = assessment;
      existing.store = recovery;
      existing.source = recovery.source ?? existing.source;
    } else {
      rounds.set(key, {
        key,
        id: recovery.id,
        requestRef: recovery.requestRef ?? recovery.credential,
        credential: recovery.credential,
        source: recovery.source ?? assessment.registration?.source ?? null,
        assessment,
        store: recovery,
      });
    }
  }

  return [...rounds.values()];
}

// 汇总某账号：确切可用的凭据、未完成或已失效的请求、经理当前能做的事。
export function accountReport({
  evidence,
  account,
  recoveries = [],
  suspensions = new Map(),
  serverFreezes = new Map(),
}) {
  const subject = describeAccount(evidence, account);
  const operations = assessOperations({
    account,
    operationsRecords: evidence.operations.filter(record => record.account === account),
    securityRecords: evidence.security,
  });

  const freeze = freezeState(evidence, account);
  const suspension = suspensions.get(account) ?? null;
  const serverFreeze = serverFreezes.get(account) ?? null;

  const entries = recoveryRounds({ evidence, account, storeRecoveries: recoveries }).map(round => {
    const { assessment } = round;
    const stored = round.store;
    const baseState = stored?.state ?? (assessment.verification?.satisfied ? 'verified' : 'collecting');
    const openedAt = stored?.createdAt ?? assessment.verifiedAt ?? null;
    const suspended = baseState === 'suspended' || Boolean(stored?.suspension);
    const invitationAt = parseInstant(stored?.invitation?.issuedAt);
    const restoredAt = parseInstant(stored?.restoredAt);
    const freezeAt = parseInstant(serverFreeze?.at);
    // 冻结指令在恢复邀请发出之后才到达：邀请失效，凭据不能再激活或继续生效。
    const laterFreeze =
      freezeAt !== null &&
      (invitationAt !== null ? freezeAt >= invitationAt : restoredAt !== null ? freezeAt >= restoredAt : true);
    const state = laterFreeze && ['restored', 'enrolled', 'verified'].includes(baseState)
      ? 'invalidated'
      : baseState;
    const displaced = baseState === 'displaced';

    const scopes = scopeStatus({
      verification: assessment.verification,
      reauthenticated: stored?.reauthenticated === true,
      suspended,
      displaced,
      laterFreeze,
    });

    // 当前身份还差什么证据：资料源的结论 + 本地办理进度。
    // 支持台尚未逐条核对时，资料源里的证词只算线索，不能算已核对的证明。
    const missing = [];
    if (!stored?.contactCheck) missing.push('支持台还没有核对工商联络证明');
    if (!stored?.shiftCheck) missing.push('支持台还没有核对值班负责人证明');
    for (const problem of assessment.verification?.missing ?? []) {
      if (!missing.includes(problem) && !problem.startsWith('还没有针对本轮申请')) {
        missing.push(problem);
      }
    }
    if (!stored?.possession) missing.push('还没有新密钥的持有证明');
    if (!stored?.reauthenticated) missing.push('还没有用新密钥再次完成的用户验证');

    return {
      id: round.id,
      requestRef: round.requestRef,
      credential: round.credential,
      source: round.source,
      state,
      active: false, // 由 resolveActive 决定
      openedAt,
      updatedAt: stored?.updatedAt ?? null,
      registration: assessment.registration ?? null,
      possession: stored?.possession
        ? {
            source: stored.possession.source,
            // 持有证明只说明能控制这把密钥；用户验证另见 reauthenticated。
            control: true,
            userVerified: stored.possession.userVerified === true,
            presentedAt: stored.possession.presentedAt ?? null,
          }
        : null,
      // 硬件提供方的签认覆盖哪次登记、哪次交互，以及该次交互实际给出的
      // 用户验证结论。支持台据此判断当前身份已有什么、还差什么。
      hardware: stored?.possession
        ? {
            source: stored.possession.source,
            registration: stored.possession.registration ?? null,
            challenge: stored.possession.challenge ?? null,
            context: stored.possession.context ?? null,
            userVerified: stored.possession.userVerified === true,
            registeredUserVerified: stored.possession.registeredUserVerified === true,
            presentedAt: stored.possession.presentedAt ?? null,
          }
        : null,
      userVerification: {
        possessionVerified: stored?.possession?.userVerified === true,
        reauthenticated: stored?.reauthenticated === true,
      },
      reauthenticated: stored?.reauthenticated === true,
      contact: assessment.contact ?? null,
      shift: assessment.shift ?? null,
      verification: assessment.verification ?? null,
      scopes,
      missing,
      invitation: stored?.invitation ?? null,
      suspension: stored?.suspension ?? null,
      authFailure: stored?.authFailure ?? null,
      history: stored?.history ?? [],
    };
  });

  const resolved = resolveActive(entries);
  const usable = resolved.filter(entry => entry.active);
  const summarize = entry => ({
    id: entry.id,
    recovery: entry.id,
    requestRef: entry.requestRef,
    credential: entry.credential,
    state: entry.state,
    missing: entry.missing,
    scopes: entry.scopes,
    registration: entry.registration,
    hardware: entry.hardware,
    userVerification: entry.userVerification,
    contact: entry.contact,
    shift: entry.shift,
    verification: entry.verification,
    invitation: entry.invitation,
    suspension: entry.suspension,
    authFailure: entry.authFailure,
    history: entry.history,
  });

  return {
    account,
    merchant: subject?.merchant ?? null,
    freeze,
    suspension,
    operations,
    operationsSummary: summarizeOperations(operations),
    // 确切可用的凭据：只有已交回或已用新密钥再次认证的一轮。
    usableCredentials: usable.map(entry => ({
      recovery: entry.id,
      requestRef: entry.requestRef,
      credential: entry.credential,
      state: entry.state,
      scopes: entry.scopes,
    })),
    // 未完成的申请，以及当前身份还差哪些证据。
    openRecoveries: resolved.filter(entry => OPEN_STATES.has(entry.state)).map(summarize),
    // 已失效或被替代的申请，办理经过仍保留。
    invalidRecoveries: resolved.filter(entry => INVALID_STATES.has(entry.state)).map(summarize),
    counts: {
      total: resolved.length,
      usable: usable.length,
      open: resolved.filter(entry => OPEN_STATES.has(entry.state)).length,
      invalid: resolved.filter(entry => INVALID_STATES.has(entry.state)).length,
    },
    recoveries: resolved,
    availableActions: availableActions({ freeze, suspension, operations, entries: resolved }),
  };
}

function availableActions({ freeze, suspension, operations, entries }) {
  const canCompleteReenrollment = entries.some(
    entry => entry.active && entry.state === 'enrolled' && entry.scopes.enroll.allowed,
  );
  const canRestore = entries.some(
    entry => entry.active && entry.state === 'restored' && entry.scopes.restore.allowed,
  );
  return {
    canViewRecovery: true,
    canCompleteReenrollment,
    canRestoreMerchantActions: canRestore,
    frozen: freeze.frozen,
    suspended: Boolean(suspension),
    actions: [
      'view-own-recovery',
      ...(canCompleteReenrollment ? ['complete-reenrollment'] : []),
      ...(canRestore ? ['manage-merchant-profile', 'change-settlement-contact'] : []),
    ],
    activeOperations: operations.filter(entry => entry.effective).map(entry => entry.id),
  };
}
