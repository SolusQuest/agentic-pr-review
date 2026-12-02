import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import type { ClientRequest, IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';

import { createRepositoryTestManagedActionSourceResolver } from '../../src/action-wrapper/launcher/action-source.js';
import { MANAGED_PAYLOAD_MAP_MAXIMUM_BYTES } from '../../src/action-wrapper/launcher/payload-map.js';
import { archiveActionSourceMetadata } from '../../runtime/tests/ActionHostTrustedProofVerifier/ManagedArchive/github-fixture.mjs';
import { managedMap, minimalManagedFiles, packageManagedFiles } from './managed-host-fixture.js';

const roots: string[] = [];
const sourceT = 'b'.repeat(40);
const treeId = 'c'.repeat(40);
const repository = 'SolusQuest/agentic-pr-review';
const actionPath = '.github/actions/agentic-pr-review';
const commitRoute = `/git/commits/${sourceT}`;
const treeRoute = `/git/trees/${treeId}?recursive=1`;
const wrapperCode = 'wrapper_action_source_';

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

interface TreeEntry {
  path: string;
  type: string;
  mode: string;
  sha: string;
  size?: number;
}

interface FixtureResponse {
  status?: number;
  headers?: Record<string, string>;
  chunks?: Buffer[];
  complete?: boolean;
  socketError?: boolean;
  bodyError?: boolean;
}

async function fixture(
  options: {
    decodedSize?: number;
    useArchiveMetadata?: boolean;
    unknownMapField?: boolean;
    localBundleSize?: number;
    changeEntries?: (entries: TreeEntry[]) => TreeEntry[];
    changeResponse?: (route: string, body: Buffer) => FixtureResponse | undefined;
  } = {},
) {
  const root = await mkdtemp(path.join(tmpdir(), 'apr-managed-action-source-'));
  roots.push(root);
  const map = managedMap(packageManagedFiles(minimalManagedFiles()).receipt);
  const json = Buffer.from(
    JSON.stringify(options.unknownMapField ? { ...map, unknown: true } : map),
  );
  const mapBytes = options.decodedSize
    ? Buffer.concat([json, Buffer.alloc(options.decodedSize - json.length, 0x20)])
    : json;
  const files: Record<string, Buffer> = {
    'action.yml': Buffer.from('metadata\n'),
    'payload-map.json': mapBytes,
    'internal/action.yml': Buffer.from('internal metadata\n'),
    'internal/prepare/action.yml': Buffer.from('prepare metadata\n'),
    'internal/dist/index.js': Buffer.alloc(options.localBundleSize ?? 979_233, 'x'),
    'internal/dist/sdk-upload.js': Buffer.alloc(3_483_773, 'x'),
    'internal/dist/prepare.js': Buffer.from('literal-prepare-fixture\n'),
    'internal/dist/cleanup.js': Buffer.from('literal-cleanup-fixture\n'),
  };
  const localEntries: TreeEntry[] = await Promise.all(
    Object.entries(files).map(async ([relative, bytes]) => {
      const file = path.join(root, relative);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, bytes);
      return {
        path: `${actionPath}/${relative}`,
        mode: '100644',
        type: 'blob',
        size: bytes.length,
        sha: createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex'),
      };
    }),
  );
  const directories = [
    '.github',
    '.github/actions',
    actionPath,
    `${actionPath}/internal`,
    `${actionPath}/internal/dist`,
    `${actionPath}/internal/prepare`,
  ].map((entry): TreeEntry => ({ path: entry, mode: '040000', type: 'tree', sha: 'a'.repeat(40) }));
  const tree = {
    sha: treeId,
    truncated: false,
    tree: [
      ...directories,
      ...(options.changeEntries?.(localEntries) ?? localEntries),
      { path: 'README.md', mode: '100644', type: 'blob', size: 42, sha: 'e'.repeat(40) },
    ],
  };
  const version = map.payload.identity.releaseVersion;
  const documents = new Map<string, object>([
    [`/commits/${version}`, { sha: sourceT }],
    [commitRoute, { sha: sourceT, tree: { sha: treeId } }],
    [treeRoute, tree],
  ]);
  const archiveFiles = Object.fromEntries(
    localEntries.map(({ path, sha, size }) => [
      path.slice(actionPath.length + 1),
      { path, type: 'file', sha, size },
    ]),
  );
  const calls: string[] = [];
  const resolveSource = createRepositoryTestManagedActionSourceResolver(
    (url, request, onResponse) => {
      expect(url.origin).toBe('https://api.github.com');
      expect(url.pathname.startsWith(`/repos/${repository}/`)).toBe(true);
      expect(request).toMatchObject({ method: 'GET', agent: false });
      expect(request.headers).toMatchObject({ Accept: 'application/vnd.github+json' });
      expect(request.headers).not.toHaveProperty('Authorization');
      const route = url.pathname.slice(`/repos/${repository}`.length) + url.search;
      calls.push(route);
      const document = options.useArchiveMetadata
        ? archiveActionSourceMetadata(
            url,
            'application/vnd.github+json',
            archiveFiles,
            sourceT,
            treeId,
          )
        : documents.get(route);
      expect(document).toBeDefined();
      const body = Buffer.from(JSON.stringify(document));
      const override = options.changeResponse?.(route, body);
      const outgoing = new EventEmitter();
      const end = () =>
        queueMicrotask(() => {
          if (override?.socketError) {
            outgoing.emit('error', new Error('PRIVATE_TRANSPORT_CANARY'));
            return;
          }
          const chunks = override?.chunks ?? [body];
          const incoming = new Readable({
            read() {
              for (const chunk of chunks) this.push(chunk);
              if (override?.bodyError) this.destroy(new Error('PRIVATE_BODY_CANARY'));
              else this.push(null);
            },
          });
          onResponse(
            Object.assign(incoming, {
              statusCode: override?.status ?? 200,
              headers: override?.headers ?? { 'content-length': String(body.length) },
              complete: override?.complete ?? true,
            }) as unknown as IncomingMessage,
          );
        });
      return Object.assign(outgoing, { end }) as unknown as ClientRequest;
    },
  );

  const request = {
    actionRoot: root,
    mapBytes,
    actionRepository: repository,
    actionRef: sourceT,
    signal: new AbortController().signal,
  };
  return {
    calls,
    map,
    mapBytes,
    version,
    resolve: (override: Partial<typeof request> = {}) => resolveSource({ ...request, ...override }),
  };
}

const assetPaths = [
  'action.yml',
  'payload-map.json',
  'internal/action.yml',
  'internal/prepare/action.yml',
  'internal/dist/index.js',
  'internal/dist/sdk-upload.js',
  'internal/dist/prepare.js',
  'internal/dist/cleanup.js',
];

function replaceTreeBody(route: string, body: Buffer, patch: object): FixtureResponse | undefined {
  if (route !== treeRoute) return;
  return {
    headers: {},
    chunks: [Buffer.from(JSON.stringify({ ...JSON.parse(body.toString('utf8')), ...patch }))],
  };
}

describe('managed Action T from exact Git commit and tree', () => {
  it('uses the isolated original-archive service for both metadata reads', async () => {
    const test = await fixture({ useArchiveMetadata: true });
    await expect(test.resolve()).resolves.toBe(sourceT);
    expect(test.calls).toEqual([commitRoute, treeRoute]);
  });
  it('authenticates all eight installed files through two metadata-only reads', async () => {
    const f = await fixture();
    await expect(f.resolve()).resolves.toBe(sourceT);
    expect(f.calls).toEqual([commitRoute, treeRoute]);
  });

  it('resolves the immutable version tag first and checks the same exact commit and tree', async () => {
    const f = await fixture();
    await expect(f.resolve({ actionRef: f.version })).resolves.toBe(sourceT);
    expect(f.calls).toEqual([`/commits/${f.version}`, commitRoute, treeRoute]);
  });

  it.each([
    { actionRepository: 'wrong/repository' },
    { actionRef: 'refs/tags/v0.2.0-internal.15' },
    { actionRef: 'main' },
    { actionRoot: 'relative' },
  ])('refuses invalid context before a metadata request', async (context) => {
    const f = await fixture();
    await expect(f.resolve(context)).rejects.toThrow(wrapperCode + 'context_invalid');
    expect(f.calls).toEqual([]);
  });

  it('honors cancellation before network without exposing the reason', async () => {
    const f = await fixture();
    const cancel = new AbortController();
    cancel.abort(new Error('PRIVATE_CANCEL_CANARY'));
    await expect(f.resolve({ signal: cancel.signal })).rejects.toThrow('wrapper_payload_cancelled');
    expect(f.calls).toEqual([]);
  });

  it.each([{ sha: 'f'.repeat(40) }, { tree: { sha: 'main' } }, { tree: null }])(
    'refuses divergent or malformed Git commit metadata',
    async (patch) => {
      const f = await fixture({
        changeResponse: (route, body) =>
          route === commitRoute
            ? {
                chunks: [Buffer.from(JSON.stringify({ ...JSON.parse(body.toString()), ...patch }))],
                headers: {},
              }
            : undefined,
      });
      await expect(f.resolve()).rejects.toThrow(wrapperCode + 'commit_invalid');
      expect(f.calls).toEqual([commitRoute]);
    },
  );

  it.each([{ sha: 'e'.repeat(40) }, { truncated: true }, { tree: {} }, { tree: [] }])(
    'refuses divergent, truncated or malformed trees',
    async (patch) => {
      const f = await fixture({
        changeResponse: (route, body) => replaceTreeBody(route, body, patch),
      });
      await expect(f.resolve()).rejects.toThrow(wrapperCode + 'tree_invalid');
      expect(f.calls).toEqual([commitRoute, treeRoute]);
    },
  );

  it.each(assetPaths)('rejects wrong Git blob digest on %s', async (relative) => {
    const f = await fixture({
      changeEntries: (entries) =>
        entries.map((entry) =>
          entry.path === `${actionPath}/${relative}` ? { ...entry, sha: '0'.repeat(40) } : entry,
        ),
    });
    await expect(f.resolve()).rejects.toThrow(wrapperCode + 'blob_mismatch');
  });

  it('rejects wrong Git blob size even with the expected digest', async () => {
    const f = await fixture({
      changeEntries: ([first, ...rest]) => [{ ...first!, size: first!.size! + 1 }, ...rest],
    });
    await expect(f.resolve()).rejects.toThrow(wrapperCode + 'blob_mismatch');
  });

  it.each([
    { mode: '100755' },
    { mode: '120000' },
    { type: 'tree' },
    { path: '.github/actions/other/action.yml' },
  ])('refuses a wrong installed file mode, type or path', async (patch) => {
    const f = await fixture({
      changeEntries: ([first, ...rest]) => [{ ...first!, ...patch }, ...rest],
    });
    await expect(f.resolve()).rejects.toThrow(wrapperCode + 'tree_invalid');
  });

  it.each(['missing', 'duplicate'] as const)('rejects a %s managed blob entry', async (kind) => {
    const f = await fixture({
      changeEntries: ([first, ...rest]) => (kind === 'missing' ? rest : [first!, first!, ...rest]),
    });
    await expect(f.resolve()).rejects.toThrow(wrapperCode + 'tree_invalid');
  });

  it('applies the independent local bundle size limit', async () => {
    const f = await fixture({ localBundleSize: 8 * 1024 * 1024 + 1 });
    await expect(f.resolve()).rejects.toThrow(wrapperCode + 'local_invalid');
  });

  it('admits the exact decoded 256 KiB map without reading a remote copy', async () => {
    const f = await fixture({ decodedSize: MANAGED_PAYLOAD_MAP_MAXIMUM_BYTES });
    expect(f.mapBytes.length).toBe(256 * 1024);
    expect(f.map.payload.identity.sourceCommit).not.toBe(sourceT);
    expect(f.map.builder.workflowCommit).not.toBe(sourceT);
    await expect(f.resolve()).resolves.toBe(sourceT);
    expect(f.calls).toEqual([commitRoute, treeRoute]);
  });

  it.each([{ decodedSize: MANAGED_PAYLOAD_MAP_MAXIMUM_BYTES + 1 }, { unknownMapField: true }])(
    'rejects over-limit or unknown-field decoded maps before metadata requests',
    async (options) => {
      const f = await fixture(options);
      await expect(f.resolve()).rejects.toThrow('wrapper_payload_map_invalid');
      expect(f.calls).toEqual([]);
    },
  );
});

describe('managed Git metadata bounds and refusal classes', () => {
  it.each([
    [commitRoute, 256 * 1024],
    [treeRoute, 2 * 1024 * 1024],
  ] as const)('enforces the independent byte cap of %s', async (responseTarget, maximum) => {
    for (const chunked of [false, true]) {
      for (const size of [maximum, maximum + 1]) {
        const f = await fixture({
          changeResponse: (route, body) => {
            if (route !== responseTarget) return;
            const padded = Buffer.concat([body, Buffer.alloc(size - body.length, 0x20)]);
            return {
              headers: chunked ? {} : { 'content-length': String(size) },
              chunks: [padded.subarray(0, 37), padded.subarray(37)],
            };
          },
        });
        if (size === maximum) await expect(f.resolve()).resolves.toBe(sourceT);
        else await expect(f.resolve()).rejects.toThrow(wrapperCode + 'metadata_invalid');
      }
    }
  });

  it('rejects oversized tag metadata before the Git commit read', async () => {
    const f = await fixture({
      changeResponse: (route) =>
        route.startsWith('/commits/')
          ? { headers: { 'content-length': String(256 * 1024 + 1) } }
          : undefined,
    });
    await expect(f.resolve({ actionRef: f.version })).rejects.toThrow(
      wrapperCode + 'metadata_invalid',
    );
    expect(f.calls).toEqual([`/commits/${f.version}`]);
  });

  it.each([
    { status: 429, headers: {}, code: 'metadata_rate_limited' },
    { status: 403, headers: { 'x-ratelimit-remaining': '0' }, code: 'metadata_rate_limited' },
    { status: 403, headers: { 'retry-after': '3' }, code: 'metadata_rate_limited' },
    { status: 403, headers: {}, code: 'metadata_refused' },
    {
      status: 302,
      headers: { location: 'https://example.invalid/private' },
      code: 'metadata_refused',
    },
    { status: 404, headers: {}, code: 'metadata_refused' },
    { status: 408, headers: {}, code: 'metadata_unavailable' },
    { status: 502, headers: {}, code: 'metadata_unavailable' },
    { status: 200, headers: { 'content-encoding': 'gzip' }, code: 'metadata_invalid' },
    { status: 200, headers: { 'content-length': '01' }, code: 'metadata_invalid' },
    { status: 200, headers: { link: 'https://example.invalid/private' }, code: 'metadata_invalid' },
  ])('reports the fixed $code class for response $status', async ({ status, headers, code }) => {
    const replyHeaders = Object.fromEntries(
      Object.entries(headers).filter(
        (entry): entry is [string, string] => typeof entry[1] === 'string',
      ),
    );
    const f = await fixture({
      changeResponse: (route) =>
        route === treeRoute ? { status, headers: replyHeaders } : undefined,
    });
    await expect(f.resolve()).rejects.toHaveProperty('message', wrapperCode + code);
    expect(f.calls).toEqual([commitRoute, treeRoute]);
  });

  it.each(['{', '{"sha":"PRIVATE_BODY_CANARY","sha":"duplicate"}', ''])(
    'rejects invalid, duplicate-key or empty JSON',
    async (json) => {
      const f = await fixture({
        changeResponse: (route) =>
          route === commitRoute ? { headers: {}, chunks: [Buffer.from(json)] } : undefined,
      });
      await expect(f.resolve()).rejects.toHaveProperty('message', wrapperCode + 'metadata_invalid');
      expect(f.calls).toEqual([commitRoute]);
    },
  );

  it.each([{ socketError: true }, { complete: false }, { bodyError: true }])(
    'reports fixed transport failure for a request or body disconnect',
    async (fault) => {
      const f = await fixture({
        changeResponse: (route) => (route === treeRoute ? fault : undefined),
      });
      await expect(f.resolve()).rejects.toHaveProperty(
        'message',
        wrapperCode + 'metadata_transport_failed',
      );
      expect(f.calls).toEqual([commitRoute, treeRoute]);
    },
  );
});
