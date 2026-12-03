import type { IncomingMessage } from 'node:http';
import type { RequestOptions } from 'node:https';

import { PAYLOAD_REPOSITORY } from './payload-map.js';
import type { RepositoryTestPayloadTransport } from './release-payload.js';
import { fail } from './validation.js';

export function takeReleaseReadToken(environment: NodeJS.ProcessEnv): string | undefined {
  const token = environment.APR_RELEASE_READ_TOKEN;
  delete environment.APR_RELEASE_READ_TOKEN;
  if (!token) return undefined;
  if (!/^[!-~]{1,2048}$/u.test(token)) fail('wrapper_release_read_token_invalid');
  return token;
}

export async function readReleaseResponse(
  url: URL,
  options: RequestOptions,
  transport: RepositoryTestPayloadTransport,
  token?: string,
): Promise<IncomingMessage> {
  const prefix = `/repos/${PAYLOAD_REPOSITORY}/`;
  const route = url.pathname.startsWith(prefix) ? url.pathname.slice(prefix.length) : '';
  const fixedQuery = route.startsWith('git/trees/')
    ? '?recursive=1'
    : route.endsWith('/assets')
      ? '?per_page=100'
      : '';
  const admitToken =
    token &&
    options.method === 'GET' &&
    url.origin === 'https://api.github.com' &&
    !url.username &&
    !url.password &&
    !url.hash &&
    url.search === fixedQuery &&
    /^(?:commits\/v[0-9]+\.[0-9]+\.[0-9]+-internal\.[1-9][0-9]*|git\/(?:commits|trees)\/[a-f0-9]{40}|releases\/(?:tags\/payload-v[0-9]+\.[0-9]+\.[0-9]+-internal\.[1-9][0-9]*|[1-9][0-9]*\/assets))$/u.test(
      route,
    );
  function send(credential?: string) {
    options.signal?.throwIfAborted();
    return new Promise<IncomingMessage>((resolve, reject) => {
      const outgoing = transport(
        url,
        credential
          ? { ...options, headers: { ...options.headers, Authorization: `Bearer ${credential}` } }
          : options,
        resolve,
      );
      outgoing.once('error', reject);
      outgoing.end();
    });
  }
  const response = await send(admitToken ? token : undefined);
  if (
    admitToken &&
    (response.statusCode === 401 ||
      response.statusCode === 404 ||
      (response.statusCode === 403 &&
        response.headers['x-ratelimit-remaining'] !== '0' &&
        response.headers['retry-after'] === undefined))
  ) {
    response.destroy();
    return send();
  }
  return response;
}
