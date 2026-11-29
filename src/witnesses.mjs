// 两条独立证明的核对者。
//
// 证明 = 同一自然人同时满足：
//   1. 在 directory 里具有该证明来源要求的登记资格（company-contact / duty-lead）；
//   2. 该登记已人工核对到自然人（person 字段）。
//
// 关键约束：接触过申请者的同一个人即使同时出现在两套联络系统里，也不能算两个人。
// 两条证明必须由不同自然人给出，否则只算一条。

import { parseInstant } from './time.mjs';

export const PROOF_ROLES = Object.freeze(['company-contact', 'duty-lead']);

// directory 里既有商户账号（带 account），也有联络系统账号（编号就是 id）。
export function findDirectoryEntry(directoryRecords, reference) {
  return (
    directoryRecords.find(record => record.account === reference) ??
    directoryRecords.find(record => record.id === reference) ??
    null
  );
}

// 核验一条联络人证词或值班回执。
// witness 记录形如 { actor, request, credential, at }，撤回记录形如 { retracts }。
// 返回结构化结果而不是直接抛错，便于报告逐条说明还缺什么。
export function checkWitness({
  witness,
  role,
  directoryRecords,
  credential,
  requestId,
  account,
  applicantPerson,
}) {
  const problems = [];
  if (witness.retracts) problems.push('这是一条撤回记录，不是证明');
  if (typeof witness.request !== 'string' || witness.request !== requestId) {
    problems.push('证词针对的是另一轮恢复申请');
  }
  if (typeof witness.credential !== 'string' || witness.credential !== credential) {
    problems.push('证词针对的是另一把候选密钥');
  }
  if (typeof witness.actor !== 'string' || !witness.actor) {
    problems.push('证词缺少证明者账号');
  } else if (account && witness.actor === account) {
    problems.push('申请者不能为自己担保');
  }

  const registered = findDirectoryEntry(directoryRecords, witness.actor);
  const person = registered?.person ?? null;
  if (!registered) problems.push('证明者账号不在商户登记中');
  else if (!person) problems.push('证明者账号尚未核对到自然人');
  else if (registered.role !== role) problems.push(`证明者不具备 ${role} 资格`);
  else if (applicantPerson && person === applicantPerson) {
    problems.push('证明者就是申请者本人');
  }

  return {
    record: witness.id ?? null,
    source: witness._source ?? null,
    role,
    actor: witness.actor ?? null,
    person,
    ok: problems.length === 0,
    problems,
    at: parseInstant(witness.at),
  };
}

export function emptyWitnessCheck(role, reason) {
  return {
    record: null,
    source: null,
    role,
    actor: null,
    person: null,
    ok: false,
    problems: [reason],
    at: null,
  };
}

// 评估两条独立证明。每条证明都是“某个已核对自然人具备对应登记资格”。
//
// 同一自然人即使跨来源同时出现，也只贡献一条。若有多个候选，优先取两条
// 来源里最近一次、且由不同自然人给出的证明；没有不同自然人时，如实报告
// 只算一条，而不是硬凑第二条。
export function assessIndependence(contactChecks, shiftChecks, { requestId, credential }) {
  const latest = checks =>
    [...checks]
      .filter(check => check.ok && check.person)
      .sort((a, b) => (a.at ?? -Infinity) - (b.at ?? -Infinity))
      .at(-1) ?? null;

  const validContacts = contactChecks.filter(check => check.ok && check.person);
  const validShifts = shiftChecks.filter(check => check.ok && check.person);

  // 优先不同自然人；各自取最近一条。
  let pair = null;
  for (const contact of [...validContacts].sort((a, b) => (b.at ?? -Infinity) - (a.at ?? -Infinity))) {
    for (const shift of [...validShifts].sort((a, b) => (b.at ?? -Infinity) - (a.at ?? -Infinity))) {
      if (contact.person !== shift.person) {
        pair = { contact, shift };
        break;
      }
    }
    if (pair) break;
  }

  // 即使没有成立的证明，也把最近一次核对留下的问题报告出来，
  // 让支持台看得出是哪条证明不合格、为什么。
  const contact = pair?.contact ?? latest(contactChecks) ?? contactChecks.at(-1) ?? null;
  const shift = pair?.shift ?? latest(shiftChecks) ?? shiftChecks.at(-1) ?? null;
  const distinct = new Set([contact, shift].filter(check => check?.ok && check?.person).map(check => check.person));

  const missing = [];
  if (!contact?.ok) {
    missing.push(`工商联络证明不足：${(contact?.problems ?? ['缺少证明']).join('、')}`);
  }
  if (!shift?.ok) {
    missing.push(`值班负责人证明不足：${(shift?.problems ?? ['缺少证明']).join('、')}`);
  }
  if (contact?.ok && shift?.ok && distinct.size < 2) {
    missing.push(`两条证明由同一自然人 ${contact.person} 给出，只算一条独立证明`);
  }

  return {
    request: requestId,
    credential,
    contact,
    shift,
    candidates: { contacts: contactChecks, shifts: shiftChecks },
    distinctPeople: [...distinct],
    independentCount: distinct.size,
    satisfied: Boolean(contact?.ok && shift?.ok && distinct.size >= 2),
    missing,
  };
}
