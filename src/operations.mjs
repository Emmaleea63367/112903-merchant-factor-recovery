// 既有会话与操作确认的效力核对。
//
// 账号标记密钥遗失后：
// - 用该凭据发出的原高风险会话立即失去效力；
// - 用该凭据签过但尚未使用的操作确认立即失去效力；
// - 已经使用过的确认只记为已使用，不再回滚；
// - 独立身份登录的同事只受自己凭据的风险记录影响。

import { credentialRisk } from './security.mjs';
import { parseInstant } from './time.mjs';

function classify(record, risk) {
  const credentialCompromised = risk.lost || risk.stolen;
  if (record.kind === 'session') {
    return credentialCompromised
      ? {
          status: 'invalidated',
          effective: false,
          reason: risk.stolen ? '凭据已确认为失窃，会话失效' : '凭据已报告遗失，会话失效',
        }
      : { status: 'active', effective: true, reason: '凭据未被报告风险' };
  }

  const used = record.consumedAt !== undefined && record.consumedAt !== null;
  if (used) {
    const consumedAt = parseInstant(record.consumedAt);
    const usedBeforeLoss =
      consumedAt !== null && risk.lostAt !== null && consumedAt <= risk.lostAt;
    return {
      status: 'consumed',
      effective: false,
      reason: usedBeforeLoss ? '在遗失报告之前已使用' : '已经使用，不再处于待用状态',
    };
  }
  if (credentialCompromised) {
    return {
      status: 'invalidated',
      effective: false,
      reason: '确认由遗失凭据签发且尚未使用，已失去效力',
    };
  }
  return { status: 'pending', effective: true, reason: '尚未使用，凭据有效' };
}

export function assessOperations({ account, operationsRecords, securityRecords }) {
  return operationsRecords.map(record => {
    const risk = credentialRisk(securityRecords, {
      account,
      credential: record.credential,
    });
    const verdict = classify(record, risk);
    return {
      id: record.id ?? null,
      account: record.account ?? null,
      credential: record.credential ?? null,
      kind: record.kind === 'session' ? 'session' : 'confirmation',
      generation: record.generation ?? null,
      action: record.action ?? null,
      at: record.at ?? null,
      issuedAt: record.issuedAt ?? null,
      consumedAt: record.consumedAt ?? null,
      ...verdict,
    };
  });
}

export function summarizeOperations(entries) {
  return {
    total: entries.length,
    active: entries.filter(entry => entry.status === 'active').length,
    pending: entries.filter(entry => entry.status === 'pending').length,
    invalidated: entries.filter(entry => entry.status === 'invalidated').length,
    consumed: entries.filter(entry => entry.status === 'consumed').length,
  };
}
