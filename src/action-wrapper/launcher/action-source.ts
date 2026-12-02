import { createHash } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import path from 'node:path';

import { readBoundedFile } from '../../../scripts/release/build-payload.format.mjs';
import {
  MANAGED_PAYLOAD_MAP_MAXIMUM_BYTES,
  parseManagedPayloadMap,
  parseHistoricalNativePayloadMapForFixture,
  PAYLOAD_REPOSITORY,
} from './payload-map.js';
import type { RepositoryTestPayloadTransport } from './release-payload.js';
import { parseStrictJson } from './strict-json.js';
import { fail, lowerHex } from './validation.js';

const ACTION_PATH = '.github/actions/agentic-pr-review';
const METADATA_LIMIT = 256 * 1024;
const TREE_METADATA_LIMIT = 2 * 1024 * 1024;

// Contents object responses inline <=1 MiB blobs as Base64 with line breaks,
// including bundled JavaScript. Larger blobs use encoding:none. Bound the
// representation using the already bounded local file, never remote metadata.
function metadataMaximum(fileBytes: number): number {
  const inlineContentLimit = 1024 * 1024;
  return fileBytes <= inlineContentLimit ? Math.max(METADATA_LIMIT, 2 * fileBytes) : METADATA_LIMIT;
}
const installedFiles = [
  ['action.yml', 64 * 1024],
  ['payload-map.json', 16 * 1024],
  ['dist/index.js', 8 * 1024 * 1024],
] as const;

export const managedInstalledFiles = [
  ['action.yml', 64 * 1024],
  ['payload-map.json', MANAGED_PAYLOAD_MAP_MAXIMUM_BYTES],
  ['internal/action.yml', 64 * 1024],
  ['internal/prepare/action.yml', 64 * 1024],
  ['internal/dist/index.js', 8 * 1024 * 1024],
  ['internal/dist/sdk-upload.js', 8 * 1024 * 1024],
  ['internal/dist/prepare.js', 8 * 1024 * 1024],
  ['internal/dist/cleanup.js', 8 * 1024 * 1024],
] as const;

export interface InstalledActionSourceRequest {
  readonly actionRoot: string;
  readonly mapBytes: Uint8Array;
  readonly actionRepository: string | undefined;
  readonly actionRef: string | undefined;
  readonly signal: AbortSignal;
}

/** Historical native source fixture only. Runner context supplies the ref. Tag use requires the R7 immutable-tag publication invariant. */
export async function resolveHistoricalInstalledActionSourceForFixture(
  request: InstalledActionSourceRequest,
): Promise<string> {
  return resolve(request, (url, options, callback) => httpsRequest(url, options, callback));
}

/** The ordinary managed Action selects this capability explicitly, never by fallback. */
export async function resolveInstalledManagedActionSource(
  request: InstalledActionSourceRequest,
): Promise<string> {
  return resolveManaged(request, (url, options, callback) => httpsRequest(url, options, callback));
}

/** Explicit repository transport seam; no input/environment selects it in the product. */
export function createRepositoryTestActionSourceResolver(
  transport: RepositoryTestPayloadTransport,
): typeof resolveHistoricalInstalledActionSourceForFixture {
  return (request) => resolve(request, transport);
}

export function createRepositoryTestManagedActionSourceResolver(
  transport: RepositoryTestPayloadTransport,
): typeof resolveInstalledManagedActionSource {
  return (request) => resolveManaged(request, transport);
}

async function resolve(
  request: InstalledActionSourceRequest,
  transport: RepositoryTestPayloadTransport,
): Promise<string> {
  const { actionRoot, actionRepository, actionRef, signal } = request;
  const mapBytes = Buffer.from(request.mapBytes);
  const map = parseHistoricalNativePayloadMapForFixture(mapBytes);
  if (
    actionRepository !== PAYLOAD_REPOSITORY ||
    !path.isAbsolute(actionRoot) ||
    (actionRef !== map.payload.identity.releaseVersion && !lowerHex(actionRef, 40))
  ) {
    fail('wrapper_action_source_invalid');
  }
  try {
    signal.throwIfAborted();
    const source = lowerHex(actionRef, 40)
      ? actionRef
      : record(
          await metadata(
            `/commits/${map.payload.identity.releaseVersion}`,
            'application/vnd.github+json',
            transport,
            signal,
          ),
        ).sha;
    if (!lowerHex(source, 40)) fail('wrapper_action_source_invalid');
    for (const [relative, maximum] of installedFiles) {
      const bytes =
        relative === 'payload-map.json'
          ? mapBytes
          : await readBoundedFile(path.join(actionRoot, relative), maximum);
      if (bytes.length > maximum) fail('wrapper_action_source_invalid');
      signal.throwIfAborted();
      const info = record(
        await metadata(
          `/contents/${ACTION_PATH}/${relative}?ref=${source}`,
          'application/vnd.github.object+json',
          transport,
          signal,
          metadataMaximum(bytes.length),
        ),
      );
      if (
        info.type !== 'file' ||
        info.path !== `${ACTION_PATH}/${relative}` ||
        info.size !== bytes.length ||
        info.sha !== gitBlobSha(bytes)
      ) {
        fail('wrapper_action_source_invalid');
      }
    }
    return source;
  } catch {
    return fail(signal.aborted ? 'wrapper_payload_cancelled' : 'wrapper_action_source_invalid');
  }
}

async function resolveManaged(
  request: InstalledActionSourceRequest,
  transport: RepositoryTestPayloadTransport,
): Promise<string> {
  const { actionRoot, actionRepository, actionRef, signal } = request;
  const mapBytes = Buffer.from(request.mapBytes);
  const version = parseManagedPayloadMap(mapBytes).payload.identity.releaseVersion;
  if (
    actionRepository !== PAYLOAD_REPOSITORY ||
    !path.isAbsolute(actionRoot) ||
    (actionRef !== version && !lowerHex(actionRef, 40))
  ) {
    fail('wrapper_action_source_context_invalid');
  }
  try {
    const get = (route: string, maximum?: number) =>
      metadata(route, 'application/vnd.github+json', transport, signal, maximum);
    const source = lowerHex(actionRef, 40)
      ? actionRef
      : asRecord(await get(`/commits/${version}`))?.sha;
    if (!lowerHex(source, 40)) fail('wrapper_action_source_commit_invalid');
    const commit = asRecord(await get(`/git/commits/${source}`));
    const treeSha = asRecord(commit?.tree)?.sha;
    if (commit?.sha !== source || !lowerHex(treeSha, 40))
      fail('wrapper_action_source_commit_invalid');
    const reply = asRecord(await get(`/git/trees/${treeSha}?recursive=1`, TREE_METADATA_LIMIT));
    if (reply?.sha !== treeSha || reply.truncated !== false || !Array.isArray(reply.tree))
      fail('wrapper_action_source_tree_invalid');
    const entries = new Map<string, Record<string, unknown>>();
    for (const raw of reply.tree) {
      const entry = asRecord(raw);
      if (typeof entry?.path !== 'string' || entries.has(entry.path))
        fail('wrapper_action_source_tree_invalid');
      entries.set(entry.path, entry);
    }
    for (const [relative, maximum] of managedInstalledFiles) {
      signal.throwIfAborted();
      const entry = entries.get(`${ACTION_PATH}/${relative}`);
      if (entry?.type !== 'blob' || entry.mode !== '100644' || !lowerHex(entry.sha, 40))
        fail('wrapper_action_source_tree_invalid');
      const bytes = await installedBytes(actionRoot, relative, maximum, mapBytes);
      if (entry.size !== bytes.length || entry.sha !== gitBlobSha(bytes))
        fail('wrapper_action_source_blob_mismatch');
    }
    signal.throwIfAborted();
    return source;
  } catch (error) {
    if (signal.aborted) fail('wrapper_payload_cancelled');
    throw error;
  }
}

async function installedBytes(
  root: string,
  relative: string,
  maximum: number,
  mapBytes: Buffer,
): Promise<Buffer> {
  try {
    return relative === 'payload-map.json'
      ? mapBytes
      : await readBoundedFile(path.join(root, relative), maximum);
  } catch {
    fail('wrapper_action_source_local_invalid');
  }
}

function gitBlobSha(bytes: Buffer): string {
  return createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
}

async function metadata(
  route: string,
  accept: 'application/vnd.github+json' | 'application/vnd.github.object+json',
  transport: RepositoryTestPayloadTransport,
  signal: AbortSignal,
  maximum = METADATA_LIMIT,
): Promise<unknown> {
  signal.throwIfAborted();
  const response: IncomingMessage = await new Promise<IncomingMessage>(
    (resolveResponse, reject) => {
      const outgoing = transport(
        new URL(`https://api.github.com/repos/${PAYLOAD_REPOSITORY}${route}`),
        {
          method: 'GET',
          agent: false,
          signal,
          headers: {
            'User-Agent': 'agentic-pr-review-action-source',
            Accept: accept,
            'X-GitHub-Api-Version': '2022-11-28',
          },
        },
        resolveResponse,
      );
      outgoing.once('error', reject);
      outgoing.end();
    },
  ).catch(() => fail('wrapper_action_source_metadata_transport_failed'));
  try {
    const status = response.statusCode;
    if (status !== 200) {
      if (
        status === 429 ||
        (status === 403 &&
          (response.headers['x-ratelimit-remaining'] === '0' ||
            response.headers['retry-after'] !== undefined))
      )
        fail('wrapper_action_source_metadata_rate_limited');
      if (status === 408 || (status !== undefined && status >= 500 && status <= 599))
        fail('wrapper_action_source_metadata_unavailable');
      fail('wrapper_action_source_metadata_refused');
    }
    const declared = response.headers['content-length'];
    if (
      response.headers.link !== undefined ||
      (response.headers['content-encoding'] !== undefined &&
        response.headers['content-encoding'] !== 'identity') ||
      (declared !== undefined && (!/^[1-9][0-9]*$/u.test(declared) || Number(declared) > maximum))
    ) {
      fail('wrapper_action_source_metadata_invalid');
    }
    const chunks: Buffer[] = [];
    let size = 0;
    try {
      for await (const value of response) {
        const bytes = Buffer.from(value as Uint8Array);
        size += bytes.length;
        if (size > maximum) break;
        chunks.push(bytes);
      }
    } catch {
      fail('wrapper_action_source_metadata_transport_failed');
    }
    if (size > maximum || size === 0) fail('wrapper_action_source_metadata_invalid');
    if (!response.complete) fail('wrapper_action_source_metadata_transport_failed');
    try {
      return parseStrictJson(Buffer.concat(chunks, size), maximum);
    } catch {
      fail('wrapper_action_source_metadata_invalid');
    }
  } finally {
    response.destroy();
  }
}

function record(value: unknown): Record<string, unknown> {
  return asRecord(value) ?? fail('wrapper_action_source_invalid');
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
