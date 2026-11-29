// 本地合成资料源的读取与验签。资料服务只读；恢复服务只信任带有效
// Ed25519 签认、且 issuer 与来源一致的记录，并以资料源自己的先后顺序解释。
//
// 资料源重启会更新演练密钥，因此验签失败时会重新取一次公钥再试。

import { createPublicKey, verify } from 'node:crypto';
import { jsonRequest } from './http.mjs';

export class FeedError extends Error {
  constructor(message) {
    super(message);
    this.name = 'FeedError';
    this.status = 502;
  }
}

function decodeEnvelope(envelope) {
  let payload;
  try {
    payload = JSON.parse(Buffer.from(envelope.payload, 'base64url').toString('utf8'));
  } catch {
    throw new FeedError('签认数据不是可解析的 JSON');
  }
  if (!payload || typeof payload !== 'object' || typeof payload.issuer !== 'string') {
    throw new FeedError('签认数据缺少 issuer');
  }
  return payload;
}

export function verifyEnvelope(envelope, publicKey) {
  if (!envelope || typeof envelope.payload !== 'string' || typeof envelope.signature !== 'string') {
    throw new FeedError('签认数据缺少 payload 或 signature');
  }
  if (envelope.issuer !== publicKey?.issuer) throw new FeedError('签认来源与公钥不一致');
  const key = createPublicKey({ key: publicKey.key, format: 'jwk' });
  const ok = verify(
    null,
    Buffer.from(envelope.payload, 'ascii'),
    key,
    Buffer.from(envelope.signature, 'base64url'),
  );
  if (!ok) throw new FeedError('签认无法验真');
  return decodeEnvelope(envelope);
}

function asInstant(value) {
  const ms = Date.parse(typeof value === 'string' ? value : '');
  return Number.isNaN(ms) ? Number.NEGATIVE_INFINITY : ms;
}

// 记录按签认内容里的时刻排序；没有时刻的保持来源顺序，并排在有时刻的记录之前。
// 这样“更新”“撤回”等没有时刻的追加记录仍按资料源顺序落在正确的位置。
function inIssuedOrder(payloads) {
  return payloads
    .map((payload, index) => ({ payload, index }))
    .sort((a, b) => {
      const delta = asInstant(a.payload.at) - asInstant(b.payload.at);
      return delta || a.index - b.index;
    })
    .map(({ payload }) => payload);
}

export class FeedClient {
  constructor(origin, { request = jsonRequest } = {}) {
    this.origin = String(origin).replace(/\/+$/, '');
    this.request = request;
    this.keys = new Map();
    this.indexPromise = null;
  }

  async #get(path) {
    let reply;
    try {
      reply = await this.request({ url: `${this.origin}${path}` });
    } catch (error) {
      throw new FeedError(`无法连接资料服务：${error.message}`);
    }
    if (!reply.ok) throw new FeedError(`资料服务拒绝 ${path}（${reply.status}）`);
    if (reply.data === null) throw new FeedError(`${path} 返回的不是 JSON`);
    return reply.data;
  }

  async index() {
    this.indexPromise ??= this.#get('/sources');
    return this.indexPromise;
  }

  async key(source, { refresh = false } = {}) {
    if (refresh || !this.keys.has(source)) {
      this.keys.set(source, this.#get(`/sources/${encodeURIComponent(source)}/key`));
    }
    return this.keys.get(source);
  }

  // 返回该来源当前演练公钥的验签形状。
  async publicKey(source) {
    return { issuer: source, key: await this.key(source) };
  }

  // 返回验真后的记录，附加来源与揭示序号两条内部字段。
  // 揭示序号只用于解释来源记录的先后，不会进入任何对外结果。
  async records(source) {
    const [key, envelopes] = await Promise.all([
      this.key(source),
      this.#get(`/sources/${encodeURIComponent(source)}/records`),
    ]);
    if (!Array.isArray(envelopes)) throw new FeedError(`${source} 的登记数据不是数组`);
    let payloads;
    try {
      payloads = envelopes.map(envelope => verifyEnvelope(envelope, { issuer: source, key }));
    } catch (error) {
      // 演练资料服务重启后公钥会更换。只对同一来源重取一次钥匙。
      const refreshed = await this.key(source, { refresh: true });
      payloads = envelopes.map(envelope => verifyEnvelope(envelope, { issuer: source, key: refreshed }));
    }
    return inIssuedOrder(payloads).map((payload, order) => ({
      ...payload,
      issuer: source,
      _source: source,
      _order: order,
    }));
  }
}

// 读取单一来源。来源必须存在；资料源的索引决定可用来源。
export async function readSource(client, source) {
  const records = await client.records(source);
  return { source, records, available: true };
}
