import { EventEmitter } from 'node:events';
import type { ClientRequest, IncomingMessage, IncomingHttpHeaders } from 'node:http';

import { expect, it } from 'vitest';

import type { RepositoryTestPayloadTransport } from './release-payload.js';
import { readReleaseResponse, takeReleaseReadToken } from './release-read.js';

const origin = 'https://api.github.com/repos/SolusQuest/agentic-pr-review';

function responses(...statuses: Array<[number, IncomingHttpHeaders?]>) {
  const headers: unknown[] = [];
  const destroyed: number[] = [];
  const transport: RepositoryTestPayloadTransport = (_url, options, onResponse) => {
    headers.push(options.headers);
    const reply = statuses.shift();
    if (!reply) throw new Error('Unexpected extra request');
    const [statusCode, responseHeaders] = reply;
    return Object.assign(new EventEmitter(), {
      end() {
        onResponse({
          statusCode,
          headers: responseHeaders ?? {},
          destroy: () => destroyed.push(statusCode),
        } as unknown as IncomingMessage);
      },
    }) as ClientRequest;
  };
  return { transport, headers, destroyed };
}

it('consumes the job read token even when its format is invalid', () => {
  const valid = { APR_RELEASE_READ_TOKEN: 'synthetic-token' };
  const invalid = { APR_RELEASE_READ_TOKEN: 'line\nbreak' };
  expect(takeReleaseReadToken(valid)).toBe('synthetic-token');
  expect(valid).toEqual({});
  expect(() => takeReleaseReadToken(invalid)).toThrow('wrapper_release_read_token_invalid');
  expect(invalid).toEqual({});
});

it.each([
  '/commits/v0.2.0-internal.19',
  '/git/commits/' + 'a'.repeat(40),
  '/git/trees/' + 'a'.repeat(40) + '?recursive=1',
  '/releases/tags/payload-v0.2.0-internal.19',
  '/releases/42/assets?per_page=100',
])('authenticates the exact metadata GET %s', async (route) => {
  const { transport, headers } = responses([200]);
  await readReleaseResponse(
    new URL(origin + route),
    { method: 'GET' },
    transport,
    'synthetic-token',
  );
  expect(headers).toEqual([{ Authorization: 'Bearer synthetic-token' }]);
});

it.each([
  [origin + '/releases/42/assets?per_page=99', 'GET'],
  [origin + '/releases/42/assets?per_page=100', 'POST'],
  ['https://github.com/SolusQuest/agentic-pr-review/releases/download/v1/foo', 'GET'],
  ['https://api.github.com/repos/SolusQuest/another/commits/v0.2.0-internal.19', 'GET'],
  [origin + '/commits/v0.2.0-internal.19?extra=1', 'GET'],
])('withholds the credential outside the exact metadata route %s %s', async (location, method) => {
  const { transport, headers } = responses([200]);
  await readReleaseResponse(new URL(location), { method }, transport, 'synthetic-token');
  expect(headers).toEqual([undefined]);
});

it('falls back once without authorization on a definite token rejection', async () => {
  const { transport, headers, destroyed } = responses([401], [200]);
  const reply = await readReleaseResponse(
    new URL(origin + '/commits/v0.2.0-internal.19'),
    { method: 'GET' },
    transport,
    'synthetic-token',
  );
  expect(reply.statusCode).toBe(200);
  expect(headers).toEqual([{ Authorization: 'Bearer synthetic-token' }, undefined]);
  expect(destroyed).toEqual([401]);
});

it('returns a typed rate-limit response without a second request', async () => {
  const { transport, headers } = responses([403, { 'x-ratelimit-remaining': '0' }]);
  const reply = await readReleaseResponse(
    new URL(origin + '/commits/v0.2.0-internal.19'),
    { method: 'GET' },
    transport,
    'synthetic-token',
  );
  expect(reply.statusCode).toBe(403);
  expect(headers).toEqual([{ Authorization: 'Bearer synthetic-token' }]);
});
