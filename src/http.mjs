// 最小的 JSON 客户端。使用 node:http 而不是全局 fetch：
// fetch 会拒绝若干“危险端口”（例如资料服务默认的 4190），而本服务需要
// 能够连接回环地址上的任意演练端口。

import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';

export class HttpError extends Error {
  constructor(message, status = 502) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
  }
}

export function jsonRequest({ method = 'GET', url, body = undefined, timeout = 10_000 } = {}) {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const send = target.protocol === 'https:' ? httpsRequest : httpRequest;
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const req = send(
      target,
      {
        method,
        headers: {
          accept: 'application/json',
          ...(payload
            ? { 'content-type': 'application/json', 'content-length': payload.length }
            : {}),
        },
        timeout,
      },
      response => {
        const parts = [];
        let size = 0;
        response.on('data', chunk => {
          size += chunk.length;
          if (size > 4 * 1024 * 1024) {
            req.destroy(new HttpError('响应太大'));
            return;
          }
          parts.push(chunk);
        });
        response.on('end', () => {
          const text = Buffer.concat(parts).toString('utf8');
          let data = null;
          let parseError = null;
          try {
            data = text ? JSON.parse(text) : null;
          } catch (error) {
            parseError = error;
          }
          resolve({
            status: response.statusCode ?? 0,
            ok: (response.statusCode ?? 0) >= 200 && (response.statusCode ?? 0) < 300,
            data,
            text,
            parseError,
          });
        });
      },
    );
    req.on('timeout', () => req.destroy(new HttpError('请求超时', 504)));
    req.on('error', error => reject(error instanceof HttpError ? error : new HttpError(`无法连接：${error.message}`)));
    if (payload) req.write(payload);
    req.end();
  });
}

export function clientFor(explicit) {
  if (explicit) return explicit;
  return async (url, options = {}) => jsonRequest({ ...options, url });
}
