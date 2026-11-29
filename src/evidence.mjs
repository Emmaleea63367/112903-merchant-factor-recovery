// 读取并验真一次判定所需的全部资料源。
//
// 每条登记由单一来源签名。判定里需要把两套联络系统的记录并到一起，
// 所以先把所有来源按 (来源, 编号) 建立索引，并保留各自来源内的先后。
// 任一来源不可用时整次判定失败：缺少冻结指令或一条证明都可能造成误开通。

import { readSource } from './feeds.mjs';

function dedupe(records, source) {
  const seen = new Set();
  for (const record of records) {
    if (typeof record.id !== 'string' || !record.id) {
      throw Object.assign(new Error(`${source} 存在缺少编号的登记`), { status: 502 });
    }
    if (seen.has(record.id)) {
      throw Object.assign(new Error(`${source} 存在重复编号 ${record.id}`), { status: 502 });
    }
    seen.add(record.id);
  }
  return records;
}

export async function loadEvidence(client, sources) {
  const loaded = {};
  const entries = await Promise.all(
    sources.map(async source => [source, await readSource(client, source)]),
  );
  for (const [source, result] of entries) loaded[source] = dedupe(result.records, source);
  return loaded;
}

function authSources(evidence) {
  return Object.keys(evidence).filter(source => source.startsWith('auth-') && source !== 'auth-original');
}

// 找到候选密钥的登记报文。候选密钥可能是来源名本身，也可能记在 credential 字段。
export function findCredentialRegistration(evidence, credential) {
  for (const source of authSources(evidence)) {
    for (const record of evidence[source]) {
      const name = record.credential ?? source;
      if (name === credential) return { source, record };
    }
  }
  return null;
}

// 资料源里的申请编号。候选密钥的登记报文通常带 request 字段；
// 没有时退回到接触过该密钥的证词，再没有就把密钥自身当作轮次编号。
export function findRequestRef(evidence, credential) {
  const registration = findCredentialRegistration(evidence, credential);
  if (typeof registration?.record.request === 'string' && registration.record.request) {
    return registration.record.request;
  }
  for (const source of ['contacts', 'shift']) {
    const witness = evidence[source]?.find(
      record => !record.retracts && record.credential === credential && typeof record.request === 'string',
    );
    if (witness) return witness.request;
  }
  return credential;
}

// 候选密钥登记的用户验证结论。只取来源登记，不接受请求方自填。
export function registrationUserVerified(evidence, credential) {
  const registration = findCredentialRegistration(evidence, credential);
  if (!registration) return null;
  return {
    source: registration.source,
    registration: registration.record.id ?? null,
    userVerified: registration.record.userVerified === true,
    request: registration.record.request ?? null,
  };
}
