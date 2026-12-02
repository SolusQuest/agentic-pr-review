import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import type { ClientRequest, IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { createRepositoryTestActionSourceResolver } from './action-source.js';

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
async function fixture(
  mutation?: string,
  largeBundle = false,
  defaultBundleMediaType = false,
  inlineBundleBytes?: number,
) {
  const root = await mkdtemp(path.join(tmpdir(), 'apr-action-t-'));
  roots.push(root);
  const version = 'v0.0.0-internal.1',
    buildId = 'd'.repeat(64);
  const map = {
    formatVersion: 1,
    repository: 'SolusQuest/agentic-pr-review',
    tag: 'payload-' + version,
    builder: {
      repository: 'SolusQuest/agentic-pr-review',
      workflowPath: '.github/workflows/release.yml',
      workflowCommit: 'c'.repeat(40),
    },
    payload: {
      formatVersion: 1,
      archiveName: 'agentic-pr-review-' + version + '-linux-x64.tar.gz',
      archiveSize: 128,
      archiveSha256: 'f'.repeat(64),
      identity: {
        releaseVersion: version,
        platform: 'linux-x64',
        sourceCommit: 'a'.repeat(40),
        sourceTree: 'e'.repeat(40),
        buildId,
        informationalVersion: version + '+build.' + buildId,
      },
      members: [
        {
          path: 'agentic-pr-review/agentic-pr-review',
          mode: 493,
          size: 1,
          sha256: 'f'.repeat(64),
        },
        { path: 'agentic-pr-review/manifest.json', mode: 420, size: 1, sha256: 'f'.repeat(64) },
        {
          path: 'agentic-pr-review/THIRD-PARTY-NOTICES.txt',
          mode: 420,
          size: 1,
          sha256: 'f'.repeat(64),
        },
      ],
    },
  };
  const mapBytes = Buffer.from(JSON.stringify(map));
  const bundle = inlineBundleBytes
    ? Buffer.alloc(inlineBundleBytes, 'x')
    : largeBundle
      ? Buffer.alloc(2 * 1024 * 1024, 'x')
      : Buffer.from('bundle\n');
  const files: Record<string, Buffer> = {
    'action.yml': Buffer.from('metadata\n'),
    'payload-map.json': mapBytes,
    'dist/index.js': bundle,
  };
  for (const [relative, bytes] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, relative)), { recursive: true });
    await writeFile(path.join(root, relative), bytes);
  }
  const calls: string[] = [];
  const resolver = createRepositoryTestActionSourceResolver((url, options, callback) => {
    expect(url.origin).toBe('https://api.github.com');
    expect(url.pathname.startsWith('/repos/SolusQuest/agentic-pr-review/')).toBe(true);
    expect(options.headers).not.toHaveProperty('Authorization');
    expect(options.agent).toBe(false);
    calls.push(url.pathname + url.search);

    const outgoing = new EventEmitter();
    const end = () => {
      const reply = (body: string, statusCode = 200, headers: Record<string, string> = {}) =>
        callback(
          Object.assign(Readable.from([Buffer.from(body)]), {
            statusCode,
            headers,
            complete: true,
          }) as unknown as IncomingMessage,
        );

      if (mutation === 'redirect') {
        reply('', 302, { location: 'https://api.github.com/other' });
        return;
      }
      if (mutation === 'oversize') {
        reply('{}', 200, { 'content-length': String(3 * 1024 * 1024) });
        return;
      }
      if (mutation === 'encoding') {
        reply('{}', 200, { 'content-encoding': 'gzip' });
        return;
      }
      if (mutation === 'duplicate') {
        reply('{"sha":"' + 'b'.repeat(40) + '","sha":"' + 'c'.repeat(40) + '"}');
        return;
      }
      const accepts = (options.headers as Record<string, string>).Accept;
      if (url.pathname.includes('/commits/')) {
        if (accepts !== 'application/vnd.github+json') {
          reply('', 415);
          return;
        }
        reply(JSON.stringify({ sha: mutation === 'bad-commit' ? 'main' : 'b'.repeat(40) }));
        return;
      }
      const relative = url.pathname.split('/.github/actions/agentic-pr-review/')[1]!;
      const bytes = files[relative]!;
      // The Contents API requires object metadata for the larger historical bundle.
      const mediaType =
        defaultBundleMediaType && relative === 'dist/index.js'
          ? 'application/vnd.github+json'
          : accepts;
      if (bytes.length > 1024 * 1024 && mediaType !== 'application/vnd.github.object+json') {
        reply('', 415);
        return;
      }
      reply(
        JSON.stringify({
          type: mutation === 'directory' ? 'dir' : 'file',
          path: mutation === 'path' ? 'other' : '.github/actions/agentic-pr-review/' + relative,
          size: bytes.length + (mutation === 'size' ? 1 : 0),
          content:
            inlineBundleBytes && bytes.length <= 1024 * 1024
              ? bytes
                  .toString('base64')
                  .match(/.{1,60}/gu)!
                  .join('\n') + '\n'
              : '',
          encoding: inlineBundleBytes && bytes.length <= 1024 * 1024 ? 'base64' : 'none',
          sha:
            mutation === 'digest'
              ? '0'.repeat(40)
              : createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex'),
        }),
      );
    };
    return Object.assign(outgoing, { end }) as unknown as ClientRequest;
  });
  const request = {
    actionRoot: root,
    mapBytes,
    actionRepository: 'SolusQuest/agentic-pr-review',
    actionRef: 'b'.repeat(40),
    signal: new AbortController().signal,
  };
  return { resolver, request, calls, version: map.payload.identity.releaseVersion };
}
describe('historical native Action T binding', () => {
  it.each([869_949, 966_209, 1024 * 1024, 1024 * 1024 + 1])(
    'binds a %i-byte bundle with the real Contents inline-content boundary',
    async (bytes) => {
      // Published .2 prepare/index sizes, then both sides of GitHub's 1 MiB boundary.
      const { resolver, request, calls } = await fixture(undefined, false, false, bytes);
      await expect(resolver(request)).resolves.toBe(request.actionRef);
      expect(calls).toHaveLength(3);
    },
  );
  it('rejects default Contents media type specifically at the multi-megabyte bundle', async () => {
    const { resolver, request, calls } = await fixture(undefined, true, true);
    await expect(resolver(request)).rejects.toThrow('wrapper_action_source_invalid');
    expect(calls).toHaveLength(3);
    expect(calls[2]).toContain('/dist/index.js?ref=');
  });
  it.each([false, true])(
    'binds a multi-megabyte bundle using bounded object metadata (tag=%s)',
    async (tag) => {
      const { resolver, request, calls, version } = await fixture(undefined, true);
      expect(await resolver({ ...request, actionRef: tag ? version : request.actionRef })).toBe(
        'b'.repeat(40),
      );
      expect(calls).toHaveLength(tag ? 4 : 3);
    },
  );
  it('uses exact SHA or protected version tag and verifies all three installed blobs', async () => {
    const { resolver, request, calls, version } = await fixture();
    expect(await resolver(request)).toBe('b'.repeat(40));
    expect(calls).toHaveLength(3);
    expect(await resolver({ ...request, actionRef: version })).toBe('b'.repeat(40));
    expect(calls).toHaveLength(7);
    expect(calls.slice(4).every((call) => call.endsWith('?ref=' + 'b'.repeat(40)))).toBe(true);
  });
  it.each(['main', 'v1', '../v0.0.0-internal.1', 'b'.repeat(39), undefined])(
    'refuses unsupported runner ref %s before network',
    async (ref) => {
      const { resolver, request, calls } = await fixture();
      await expect(resolver({ ...request, actionRef: ref })).rejects.toThrow(
        'wrapper_action_source_invalid',
      );
      expect(calls).toEqual([]);
    },
  );
  it.each([
    'redirect',
    'oversize',
    'encoding',
    'duplicate',
    'bad-commit',
    'directory',
    'path',
    'size',
    'digest',
  ])('fails closed on metadata %s', async (mutation) => {
    const { resolver, request, version } = await fixture(mutation);
    await expect(resolver({ ...request, actionRef: version })).rejects.toThrow(
      'wrapper_action_source_invalid',
    );
  });
  it('honors cancellation without network or leaked exception details', async () => {
    const { resolver, request, calls } = await fixture();
    const controller = new AbortController();
    controller.abort('PRIVATE_CANARY');
    await expect(resolver({ ...request, signal: controller.signal })).rejects.toThrow(
      'wrapper_payload_cancelled',
    );
    expect(calls).toEqual([]);
  });
});
