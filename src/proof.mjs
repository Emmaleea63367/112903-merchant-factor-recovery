// 新通行密钥的持有证明。
//
// 证明是一次带签名的挑战响应：由登记了该候选密钥的演练来源，对“本次挑战 +
// 本次业务上下文”签认。它只证明申请者能控制这把新密钥，不证明用户本人到场。
// 用户验证结论只取该来源登记报文里的 userVerified，不接受请求方代填。

import { verifyEnvelope } from './feeds.mjs';
import { jsonRequest } from './http.mjs';

export class ProofError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.name = 'ProofError';
    this.status = status;
  }
}

// 业务上下文由恢复服务固定：本次恢复编号 + 本次候选密钥 + 用途 + 登记编号。
// 调用方无法自行挑选要绑定的对象；换一把密钥或换一轮申请都必须重新证明。
export function proofContext({ recoveryId, credential, purpose, registration }) {
  return JSON.stringify({
    recovery: recoveryId,
    credential,
    purpose,
    registration: registration ?? null,
  });
}

// 验真一份由申请者转交的挑战响应。签名与来源公钥、挑战、上下文都要对上。
export class Authenticator {
  constructor(origin, { request = jsonRequest } = {}) {
    this.origin = String(origin).replace(/\/+$/, '');
    this.request = request;
    this.sources = new Map();
  }

  async #source(source) {
    if (!this.sources.has(source)) {
      const reply = await this.request({
        url: `${this.origin}/sources/${encodeURIComponent(source)}/key`,
      });
      if (!reply.ok) throw new ProofError('无法取得认证器来源公钥', 502);
      this.sources.set(source, { issuer: source, key: reply.data });
    }
    return this.sources.get(source);
  }

  async verify({ source, envelope, challenge, context, secrets }) {
    if (!envelope || typeof envelope !== 'object') throw new ProofError('缺少持有证明');
    if (typeof envelope.payload !== 'string' || typeof envelope.signature !== 'string') {
      throw new ProofError('持有证明格式不正确');
    }
    let payload;
    try {
      payload = verifyEnvelope(envelope, await this.#source(source));
    } catch {
      throw new ProofError('持有证明无法验真', 422);
    }
    if (payload.challenge !== challenge) throw new ProofError('证明没有绑定本次挑战', 422);
    if (payload.context !== context) throw new ProofError('证明没有绑定本次业务上下文', 422);
    const acknowledged = payload.registration ?? null;
    if (secrets?.registration !== undefined && acknowledged !== secrets.registration) {
      throw new ProofError('证明覆盖的不是本次登记的密钥', 422);
    }
    return {
      source,
      challenge,
      context,
      registration: acknowledged,
      // 硬件提供方对本次交互给出的用户验证结论。
      userVerified: payload.userVerified === true,
      presentedAt: typeof payload.at === 'string' ? payload.at : null,
    };
  }
}
