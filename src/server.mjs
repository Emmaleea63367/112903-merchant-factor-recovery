// 服务端 HTTP 接口。资料服务只读；这里只接受恢复流程本身需要的请求，
// 并把资料源的验签结果和本地状态一起交给调用方。

import { createServer } from 'node:http';
import { SupportDesk } from './support.mjs';
import { FeedClient, FeedError } from './feeds.mjs';
import { Authenticator, ProofError } from './proof.mjs';
import { Store } from './store.mjs';
import { jsonRequest } from './http.mjs';
import { accountReport } from './recovery.mjs';
import { assessOperations } from './operations.mjs';

export class RecoveryError extends Error {
  constructor(message, status = 400, details = undefined) {
    super(message);
    this.name = 'RecoveryError';
    this.status = status;
    this.details = details;
  }
}

function send(response, status, data) {
  response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  response.end(JSON.stringify(data));
}

async function readJson(request) {
  const parts = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 65536) throw new RecoveryError('请求太大', 413);
    parts.push(chunk);
  }
  if (!parts.length) return {};
  try {
    return JSON.parse(Buffer.concat(parts).toString('utf8'));
  } catch {
    throw new RecoveryError('请求不是有效 JSON', 400);
  }
}

function requireString(body, field) {
  if (typeof body[field] !== 'string' || !body[field]) {
    throw new RecoveryError(`缺少 ${field}`, 400);
  }
  return body[field];
}

// 构建恢复服务。返回 { server, desk, store, reports }，便于测试直接驱动。
export async function openRecovery({
  feedsOrigin,
  port = 0,
  host = '127.0.0.1',
  stateFile = null,
  request = jsonRequest,
  clock = () => new Date().toISOString(),
} = {}) {
  if (!feedsOrigin) throw new Error('需要资料服务地址');
  const client = new FeedClient(feedsOrigin, { request });
  const authenticator = new Authenticator(feedsOrigin, { request });
  const store = await new Store({ file: stateFile, now: clock }).load();
  const desk = new SupportDesk({ client, store, authenticator, clock });

  // 供测试与支持台查询的汇总：读取资料源后叠加服务状态。
  async function reports(account) {
    const evidence = await desk.evidence();
    return accountReport({
      evidence,
      account,
      recoveries: store.recoveriesFor(account),
      suspensions: store.suspensions,
      serverFreezes: store.freezes,
    });
  }

  const routes = [
    ['GET', /^\/health$/, async () => ({ status: 'ok', service: 'merchant-factor-recovery' })],

    // 支持台开启一轮恢复申请。
    ['POST', /^\/recoveries$/, async ({ body }) => {
      const account = requireString(body, 'account');
      const credential = requireString(body, 'credential');
      const { recovery, risk } = await desk.open({ account, credential });
      return { status: 201, data: { recovery, risk } };
    }],

    // 申请者取得挑战。挑战与本次申请、本把候选密钥绑定。
    ['POST', /^\/recoveries\/([^/]+)\/challenge$/, async ({ params, body }) => {
      const challenge = await desk.challenge({
        recoveryId: params[0],
        purpose: typeof body.purpose === 'string' ? body.purpose : 'possession',
      });
      return { challenge };
    }],

    // 申请者提交新密钥的持有证明。proof 是由演练认证器签认、由申请者转交的
    // 挑战响应；服务只验真，不代签。
    ['POST', /^\/recoveries\/([^/]+)\/possession$/, async ({ params, body }) => {
      const challengeId = requireString(body, 'challenge');
      const proof = await desk.presentPossession({
        recoveryId: params[0],
        challengeId,
        proof: body.proof,
      });
      return {
        possession: {
          source: proof.source,
          userVerified: proof.userVerified,
          challenge: proof.challenge,
        },
      };
    }],

    // 支持台核对一条证明。
    ['POST', /^\/recoveries\/([^/]+)\/witnesses$/, async ({ params, body }) => {
      const source = requireString(body, 'source');
      const recordId = requireString(body, 'record');
      const check = await desk.witness({ recoveryId: params[0], source, recordId });
      return { check };
    }],

    // 重新评估本轮还缺哪些证据。
    ['POST', /^\/recoveries\/([^/]+)\/evaluate$/, async ({ params }) => {
      const evaluation = await desk.evaluate(params[0]);
      return {
        ready: evaluation.ready,
        closed: evaluation.closed === true,
        ...(evaluation.state ? { state: evaluation.state } : {}),
        missing: evaluation.ready ? [] : (evaluation.missing ?? []),
        verification: evaluation.verification ?? null,
      };
    }],

    // 仅登记：用新密钥再次认证。
    ['POST', /^\/recoveries\/([^/]+)\/reenroll$/, async ({ params, body }) => {
      const challengeId = requireString(body, 'challenge');
      const proof = await desk.reauthenticate({
        recoveryId: params[0],
        challengeId,
        proof: body.proof,
      });
      return { reauthenticated: true, userVerified: proof.userVerified };
    }],

    // 完整恢复。
    ['POST', /^\/recoveries\/([^/]+)\/restore$/, async ({ params }) => {
      const result = await desk.restore({ recoveryId: params[0] });
      return { restored: result.restored, restoredAt: result.restoredAt };
    }],

    // 本人中止前先取挑战；挑战绑定原凭据与中止用途。
    ['POST', /^\/accounts\/([^/]+)\/withdraw\/challenge$/, async ({ params }) => {
      const challenge = await desk.withdrawalChallenge({ account: params[0] });
      return { challenge };
    }],

    // 本人中止：申请者交回原凭据对本次挑战的签认，服务验真后才接受。
    ['POST', /^\/accounts\/([^/]+)\/withdraw$/, async ({ params, body }) => {
      const challengeId = requireString(body, 'challenge');
      const suspension = await desk.withdraw({
        account: params[0],
        challengeId,
        proof: body.proof,
        reason: typeof body.reason === 'string' ? body.reason : null,
      });
      return { suspension };
    }],

    // 风控冻结指令。
    ['POST', /^\/accounts\/([^/]+)\/freeze$/, async ({ params, body }) => {
      const instruction = await desk.freeze({
        account: params[0],
        reason: typeof body.reason === 'string' ? body.reason : undefined,
      });
      return { freeze: instruction };
    }],

    // 独立身份登录的同事按各自权限查询自己的操作与恢复进度。
    ['GET', /^\/accounts\/([^/]+)\/operations$/, async ({ params }) => {
      const evidence = await desk.evidence();
      const account = params[0];
      const entries = assessOperations({
        account,
        operationsRecords: evidence.operations.filter(record => record.account === account),
        securityRecords: evidence.security,
      });
      return { account, operations: entries };
    }],

    // 经理通过当前身份查询可做的事。
    ['GET', /^\/accounts\/([^/]+)\/actions$/, async ({ params }) => {
      const report = await reports(params[0]);
      if (!report.merchant && !report.recoveries.length) {
        throw new RecoveryError('没有此商户账号', 404);
      }
      return {
        account: report.account,
        freeze: report.freeze,
        availableActions: report.availableActions,
      };
    }],

    // 支持台接手：确切可用的凭据与未完成、已失效的请求分别列出。
    ['GET', /^\/accounts\/([^/]+)\/recovery$/, async ({ params }) => {
      const report = await reports(params[0]);
      if (!report.merchant && !report.recoveries.length) {
        throw new RecoveryError('没有此商户账号', 404);
      }
      return report;
    }],

    // 完整办理经过，供支持台接手中断的案件。
    ['GET', /^\/accounts\/([^/]+)\/handoff$/, async ({ params }) => {
      return desk.handoff(params[0]);
    }],
  ];

  const server = createServer(async (request, response) => {
    try {
      const url = new URL(request.url, 'http://localhost');
      for (const [method, pattern, handler] of routes) {
        if (request.method !== method) continue;
        const match = pattern.exec(url.pathname);
        if (!match) continue;
        const body = method === 'POST' ? await readJson(request) : {};
        const result = await handler({ params: match.slice(1).map(decodeURIComponent), body });
        if (result && typeof result === 'object' && 'status' in result && 'data' in result) {
          send(response, result.status, result.data);
        } else {
          send(response, 200, result);
        }
        return;
      }
      send(response, 404, { error: '没有此接口' });
    } catch (error) {
      const status = error.status ?? 500;
      const payload = { error: error.message };
      if (error.details) payload.details = error.details;
      send(response, status, payload);
    }
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });
  return { server, desk, store, reports };
}

export { FeedError, ProofError };
