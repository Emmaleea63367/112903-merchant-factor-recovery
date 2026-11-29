// 决定“原凭据是否已经失去效力”的单一判定点。
//
// 规则：
// - 同一商户账号的遗失报告，使该账号在报告时刻及之后发出的原凭据立即失去效力。
//   风险记录按商户授权的风控通知登记，不区分配置来源。
// - 一旦原凭据被报告遗失，它不能再被用来提交中止、也不能作为重新开通的证据。
// - 确认为失窃时冻结继续有效。确立失窃之后新登记的候选密钥不受此前遗失报告影响；
//   但申请者若仍用原凭据提出中止，仍按原凭据已失效处理。

import { parseInstant } from './time.mjs';

export const RISK_KINDS = Object.freeze({ lost: 'lost', stolen: 'stolen' });

export function riskRecordsFor(securityRecords, { account, credential } = {}) {
  return securityRecords.filter(record => {
    if (record.kind !== RISK_KINDS.lost && record.kind !== RISK_KINDS.stolen) return false;
    if (credential && record.credential !== credential) return false;
    if (account && record.account !== account) return false;
    return true;
  });
}

// 该凭据在账号上的风险摘要。时刻取各自来源里该账号的风险记录。
export function credentialRisk(securityRecords, { account, credential }) {
  const scoped = riskRecordsFor(securityRecords, { account, credential });
  let lostAt = null;
  let stolenAt = null;
  for (const record of scoped) {
    const at = parseInstant(record.at);
    if (at === null) continue;
    if (record.kind === RISK_KINDS.lost && (lostAt === null || at < lostAt)) lostAt = at;
    if (record.kind === RISK_KINDS.stolen && (stolenAt === null || at > stolenAt)) stolenAt = at;
  }
  return {
    lostAt,
    stolenAt,
    lost: lostAt !== null,
    stolen: stolenAt !== null,
    // 遗失与失窃都会冻结；失窃只会让结论更严格。
    frozen: lostAt !== null || stolenAt !== null,
  };
}
