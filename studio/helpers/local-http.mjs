import http from 'node:http';
import https from 'node:https';
import { Readable } from 'node:stream';

// CPU inference and rendering can exceed Node fetch's five-minute wait for
// response headers. For local JSON POSTs use the caller's deadline instead.
// Return redirects untouched so the MCP client's origin checks still apply.
export function localFetch(url, init) {
  if (init?.method !== 'POST') return fetch(url, init);
  const target = new URL(url);
  const client = target.protocol === 'https:' ? https : http;
  return new Promise((resolve, reject) => {
    const request = client.request(target, {
      method: 'POST', headers: Object.fromEntries(new Headers(init.headers)), signal: init.signal,
    }, response => {
      const empty = [204, 205, 304].includes(response.statusCode);
      if (empty) response.resume();
      resolve(new Response(empty ? null : Readable.toWeb(response), {
        status: response.statusCode, headers: response.headers,
      }));
    });
    request.on('error', reject);
    request.end(init.body);
  });
}
