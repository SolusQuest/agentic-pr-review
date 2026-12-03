import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { canonicalJson, sha256 } from '../../scripts/release/build-payload.format.mjs';
import { promoteCandidate, promotionDiagnostic } from '../../scripts/release/promote-candidate.mjs';
import {
  parsePromotionRequest,
  promotionIntentName,
  PROMOTION_LIMITS,
} from '../../scripts/release/promote-candidate.format.mjs';
import { promotionFixture } from './promotion.fixtures.mjs';
import { stagingFixture } from './staging.fixtures.mjs';
import {
  finishStageCandidate,
  verifyStagedEvidence,
} from '../../scripts/release/stage-candidate.mjs';
import { stageHttp } from '../../scripts/release/stage-candidate.http.mjs';
const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  for (const p of roots.splice(0)) rmSync(p, { recursive: true, force: true });
});
async function fixture(completion = false) {
  const x = await promotionFixture(vi, { completion });
  roots.push(x.f.root);
  return x;
}
const run = (x: any, input = x.input, extra = {}) =>
  promoteCandidate(
    input,
    { ...x.env, ...extra },
    { transport: x.transport, waitForPublicRead: async () => {} },
  );

describe('P5 synthetic immutable promotion, original bytes and tag-last recovery', () => {
  test('format3 traverses actual P9 parser and shared reader without rewriting either failed producer', async () => {
    const x: any = await stagingFixture(vi, { finish: true });
    roots.push(x.f.root);
    await finishStageCandidate(x.input, { ...x.env }, { transport: x.transport });
    const record = JSON.parse(readFileSync(join(x.input.output, 'staged-pair.json'), 'utf8'));
    const request: any = {
      formatVersion: 1,
      kind: 'r7-promotion-request',
      channel: 'PUBLIC',
      stageRequest: x.request,
      stageRequestSha256: x.env.R7_STAGE_REQUEST_SHA256,
      stagedRecord: record,
      stagedRecordSha256: sha256(canonicalJson(record)),
      approvalId: 'synthetic-publication-approval',
      validUntil: x.request.validUntil,
      controlCommit: x.finishRequest.controlCommit,
      environmentId: '702',
      actionRulesetId: '703',
      redistributionApprovalSha256: 'f'.repeat(64),
    };
    const verify = async () => {
      const bytes = Buffer.from(canonicalJson(request));
      const parsed = parsePromotionRequest(bytes, sha256(bytes));
      return verifyStagedEvidence(
        {
          ...x.input,
          stageRequestSha256: parsed.stageRequestSha256,
          expectedRecordBytes: Buffer.from(canonicalJson(parsed.stagedRecord)),
          expectedRecordSha256: parsed.stagedRecordSha256,
        },
        x.env,
        stageHttp(x.env.R7_STAGING_TOKEN),
        x.transport,
      );
    };
    await expect(verify()).rejects.toThrow('completion_producer_denied');
    Object.assign(x.state.finishRun, { status: 'completed', conclusion: 'success' });
    Object.assign(x.state.finishJob, { status: 'completed', conclusion: 'success' });
    await expect(verify()).resolves.toHaveProperty('state.id', '801');
    const original = structuredClone(record);
    record.completion.request.origin.intentSha256 = 'a'.repeat(64);
    request.stagedRecordSha256 = sha256(canonicalJson(record));
    await expect(verify()).rejects.toThrow();
    Object.assign(record, structuredClone(original));
    record.formatVersion = 2;
    record.completion.request = x.completionRequest;
    record.completion.requestSha256 = x.env.R7_STAGE_COMPLETION_REQUEST_SHA256;
    request.stagedRecordSha256 = sha256(canonicalJson(record));
    await expect(verify()).rejects.toThrow();
    expect(x.state.writes.map((w: any) => w.method)).toEqual(['INTENT', 'POST']);
    expect(x.state.stageRun.conclusion).toBe('failure');
    expect(x.state.completionRun.conclusion).toBe('failure');
  });
  test('dedicated completion format2 traverses actual promotion parser, shared evidence and tag-last consumer', async () => {
    const x = await fixture(true);
    expect(x.request.stagedRecord.formatVersion).toBe(2);
    expect(x.state.stageRun.conclusion).toBe('failure');
    expect(x.state.completionRun.conclusion).toBe('success');
    await expect(run(x)).resolves.toHaveProperty('releaseId', '801');
    expect(x.state.writes.map((w: any) => w.method)).toEqual(['INTENT', 'PATCH', 'POST']);
    expect(
      x.state.allCalls.some((c: any) =>
        new URL(c.url).pathname.endsWith('/actions/runs/503/approvals'),
      ),
    ).toBe(true);
    expect(x.state.publicReads).toHaveLength(14);
  });
  test.each(['downgrade', 'swapped-producer', 'foreign-reviewer'])(
    'actual promotion refuses completion %s before publication reservation',
    async (kind) => {
      const x = await fixture(true);
      const record: any = x.request.stagedRecord;
      if (kind === 'downgrade') {
        record.formatVersion = 1;
        delete record.completion;
      }
      if (kind === 'swapped-producer') record.completion.intent.producer = record.intent.producer;
      if (kind === 'foreign-reviewer') x.state.approvals[0].user.id = 999;
      x.request.stagedRecordSha256 = sha256(canonicalJson(record));
      x.approved();
      await expect(run(x)).rejects.toThrow();
      expect(x.state.writes).toHaveLength(0);
    },
  );
  test('same-run concurrent invocations have one durable local owner and at most one mutation per operation', async () => {
    const x = await fixture();
    const outcomes = await Promise.allSettled([run(x), run(x, x.again())]);
    expect(outcomes.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(x.state.writes.map((w: any) => w.method)).toEqual(['INTENT', 'PATCH', 'POST']);
  });
  test.each(['35', null])(
    'public preflight stops before any writes with capacity %s',
    async (remaining) => {
      const x = await fixture();
      x.state.publicReadsRemaining = remaining;
      const diagnostic = await run(x).then(() => 'unexpected success', promotionDiagnostic);
      expect(diagnostic).toContain(
        'checkpoint=public_capacity_preflight outcome=not_attempted code=promotion_public_read_capacity_unavailable',
      );
      expect(x.state.writes).toHaveLength(0);
    },
    30_000,
  );

  test.each([
    ['ordinary denial', {}, 'promotion_public_read_http_403'],
    ['rate limit', { 'x-ratelimit-remaining': '0' }, 'promotion_public_rate_limited'],
  ])(
    'public preflight distinguishes %s without exposing response data',
    async (_, headers, code) => {
      const x = await fixture();
      const fetch = globalThis.fetch;
      vi.stubGlobal('fetch', async (url: string | URL, options?: RequestInit) => {
        if (
          new URL(url).pathname.endsWith('/releases') &&
          !new Headers(options?.headers).has('Authorization')
        ) {
          return new Response('PRIVATE-CANARY', { status: 403, headers: headers as HeadersInit });
        }
        return fetch(url, options);
      });
      const diagnostic = await run(x).then(() => 'unexpected success', promotionDiagnostic);
      expect(diagnostic).toContain(
        'checkpoint=public_capacity_preflight outcome=not_attempted code=' + code,
      );
      expect(diagnostic).not.toContain('PRIVATE-CANARY');
      expect(x.state.writes).toHaveLength(0);
    },
    30_000,
  );

  test('anonymous preflight honors Retry-After before reserving production writes', async () => {
    const x = await fixture();
    const fetch = globalThis.fetch;
    let attempts = 0;
    vi.stubGlobal('fetch', async (url: string | URL, options?: RequestInit) => {
      if (
        x.state.writes.length === 0 &&
        new URL(url).pathname.endsWith('/releases') &&
        !new Headers(options?.headers).has('Authorization') &&
        ++attempts === 1
      ) {
        return new Response(null, { status: 429, headers: { 'retry-after': '80' } });
      }
      return fetch(url, options);
    });
    const wait = vi.fn(async () => {
      expect(x.state.writes).toHaveLength(0);
    });
    await expect(
      promoteCandidate(x.input, { ...x.env }, { transport: x.transport, waitForPublicRead: wait }),
    ).resolves.toHaveProperty('releaseId', '801');
    expect(attempts).toBe(2);
    expect(wait.mock.calls).toEqual([[80_000]]);
    expect(x.state.writes.map((w: any) => w.method)).toEqual(['INTENT', 'PATCH', 'POST']);
  }, 30_000);

  test('anonymous preflight does not restart a read after the retry window', async () => {
    const x = await fixture();
    const fetch = globalThis.fetch;
    let attempts = 0;
    vi.stubGlobal('fetch', async (url: string | URL, options?: RequestInit) => {
      if (
        new URL(url).pathname.endsWith('/releases') &&
        !new Headers(options?.headers).has('Authorization')
      ) {
        attempts++;
        return new Response(null, { status: 429, headers: { 'retry-after': '1' } });
      }
      return fetch(url, options);
    });
    const wait = vi.fn(async () => {
      vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 181_000);
    });
    const diagnostic = await promoteCandidate(
      x.input,
      { ...x.env },
      { transport: x.transport, waitForPublicRead: wait },
    ).then(() => 'unexpected success', promotionDiagnostic);
    expect(diagnostic).toContain('code=promotion_public_rate_limited');
    expect(attempts).toBe(1);
    expect(wait.mock.calls).toEqual([[1000]]);
    expect(x.state.writes).toHaveLength(0);
  }, 30_000);

  test.each(['protection', 'refs', 'release', 'assets'])(
    'original fenced owner reobserves a transient authenticated %s GET failure without rewriting',
    async (region) => {
      const x = await fixture();
      const fetch = globalThis.fetch;
      const route = {
        protection: '/rulesets/703',
        refs: '/git/ref/tags/' + x.input.releaseVersion,
        release: '/releases/801',
        assets: '/releases/assets/' + x.staged.assets.at(-1).id,
      }[region];
      let attempts = 0;
      vi.stubGlobal('fetch', async (url: string | URL, options?: RequestInit) => {
        if (
          x.state.writes.length === 1 &&
          options?.method === 'GET' &&
          new URL(url).pathname.endsWith(route!) &&
          new Headers(options?.headers).has('Authorization') &&
          ++attempts <= 2
        ) {
          throw new TypeError('PRIVATE-CANARY');
        }
        return fetch(url, options);
      });
      const wait = vi.fn(async () => {
        expect(x.state.writes).toHaveLength(1);
      });
      await expect(
        promoteCandidate(
          x.input,
          { ...x.env },
          {
            transport: x.transport,
            waitForAuthenticatedRead: wait,
          },
        ),
      ).resolves.toHaveProperty('releaseId', '801');
      expect(attempts).toBe(3);
      expect(wait.mock.calls).toEqual([[1000], [2000]]);
      expect(x.state.writes.map((w: any) => w.method)).toEqual(['INTENT', 'PATCH', 'POST']);
    },
    30_000,
  );

  test.each(['persistent transport', 'HTTP refusal', 'expired during wait'])(
    'fenced %s leaves the exact draft unchanged with a fixed read-check diagnostic',
    async (failure) => {
      const x = await fixture();
      const fetch = globalThis.fetch;
      let attempts = 0;
      vi.stubGlobal('fetch', async (url: string | URL, options?: RequestInit) => {
        if (x.state.writes.length === 1 && new URL(url).pathname.endsWith('/rulesets/703')) {
          attempts++;
          if (failure === 'HTTP refusal') return new Response('PRIVATE-CANARY', { status: 503 });
          throw new TypeError('PRIVATE-CANARY');
        }
        return fetch(url, options);
      });
      const wait = vi.fn(async () => {
        if (failure === 'expired during wait')
          vi.spyOn(Date, 'now').mockReturnValue(Date.parse(x.request.validUntil));
      });
      const diagnostic = await promoteCandidate(
        x.input,
        { ...x.env },
        {
          transport: x.transport,
          waitForAuthenticatedRead: wait,
        },
      ).then(() => 'unexpected success', promotionDiagnostic);
      expect(attempts).toBe(failure === 'persistent transport' ? 3 : 1);
      expect(wait.mock.calls).toEqual(
        failure === 'persistent transport'
          ? [[1000], [2000]]
          : failure === 'expired during wait'
            ? [[1000]]
            : [],
      );
      expect(diagnostic).toContain('checkpoint=pre_publish_checks outcome=not_attempted');
      const code =
        failure === 'persistent transport'
          ? 'promotion_transport_unknown read_check=protection'
          : failure === 'HTTP refusal'
            ? 'promotion_read_denied'
            : 'promotion_authority_expired';
      expect(diagnostic).toContain('code=' + code);
      expect(diagnostic).not.toContain('PRIVATE-CANARY');
      expect(x.state.releases[0].draft).toBe(true);
      expect(x.state.writes.map((w: any) => w.method)).toEqual(['INTENT']);
    },
    30_000,
  );

  test('published rate limited read honors Retry-After within the visibility window', async () => {
    const x = await fixture();
    const fetch = globalThis.fetch;
    let blocked = false;
    vi.stubGlobal('fetch', async (url: string | URL, options?: RequestInit) => {
      if (
        !blocked &&
        !x.state.releases[0].draft &&
        new URL(url).pathname.endsWith('/releases') &&
        !new Headers(options?.headers).has('Authorization')
      ) {
        blocked = true;
        return new Response(null, { status: 429, headers: { 'retry-after': '7' } });
      }
      return fetch(url, options);
    });
    const wait = vi.fn(async () => {});
    await expect(
      promoteCandidate(x.input, { ...x.env }, { transport: x.transport, waitForPublicRead: wait }),
    ).resolves.toHaveProperty('releaseId', '801');
    expect(wait.mock.calls).toEqual([[7000]]);
    expect(x.state.writes.map((w: any) => w.method)).toEqual(['INTENT', 'PATCH', 'POST']);
  }, 30_000);
  test('one original owner waits for the public release and asset before creating the tag', async () => {
    const x = await fixture();
    const fetch = globalThis.fetch;
    const firstAsset = x.staged.assets[0];
    let listMissing = true;
    let assetMissing = true;
    vi.stubGlobal('fetch', async (url: string | URL, options?: RequestInit) => {
      const path = new URL(url).pathname;
      if (!new Headers(options?.headers).has('Authorization')) {
        if (listMissing && !x.state.releases[0].draft && path.endsWith('/releases')) {
          listMissing = false;
          return Response.json([]);
        }
        if (assetMissing && path.endsWith('/releases/assets/' + firstAsset.id)) {
          assetMissing = false;
          return new Response(null, { status: 404 });
        }
      }
      return fetch(url, options);
    });
    const wait = vi.fn(async () => {});
    await expect(
      promoteCandidate(x.input, { ...x.env }, { transport: x.transport, waitForPublicRead: wait }),
    ).resolves.toHaveProperty('releaseId', '801');
    expect(wait.mock.calls).toEqual([[1000], [2000]]);
    expect(x.state.writes.map((w: any) => w.method)).toEqual(['INTENT', 'PATCH', 'POST']);
  }, 30_000);
  test('exhausted public visibility leaves the Action tag absent with a fixed diagnostic', async () => {
    const x = await fixture();
    x.state.publicFault = 'unavailable';
    const wait = vi.fn(async () => {});
    const diagnostic = await promoteCandidate(
      x.input,
      { ...x.env },
      { transport: x.transport, waitForPublicRead: wait },
    ).then(() => 'unexpected success', promotionDiagnostic);
    expect(wait.mock.calls).toEqual([[1000], [2000], [4000], [8000], [16000]]);
    expect(diagnostic).toContain(
      'checkpoint=public_release_readback outcome=not_attempted code=promotion_public_read_unavailable',
    );
    expect(x.state.writes.map((w: any) => w.method)).toEqual(['INTENT', 'PATCH']);
  }, 30_000);
  test('full P3/P4 composition, separate P/R, public reacquisition and runtime proof precede exact T tag', async () => {
    const x = await fixture();
    vi.stubEnv('R7_PUBLISH_TOKEN', x.env.R7_PUBLISH_TOKEN);
    vi.stubEnv('R7_PROTECTION_TOKEN', x.env.R7_PROTECTION_TOKEN);
    const before = new Map([...x.state.assets.values()].map((a: any) => [a.id, sha256(a.bytes)]));
    const result = await run(x);
    expect(x.control).not.toBe(x.request.stageRequest.controlCommit);
    expect(x.state.writes.map((w: any) => w.method)).toEqual(['INTENT', 'PATCH', 'POST']);
    expect(x.state.writes[1].body).toEqual({
      draft: false,
      prerelease: true,
      make_latest: 'false',
    });
    expect(x.state.writes[2].body).toEqual({
      ref: 'refs/tags/' + x.input.releaseVersion,
      sha: x.f.action,
    });
    expect(x.state.publicReads.sort()).toEqual(x.staged.assets.map((a: any) => a.name).sort());
    expect(new Map([...x.state.assets.values()].map((a: any) => [a.id, sha256(a.bytes)]))).toEqual(
      before,
    );
    const record = JSON.parse(readFileSync(join(x.input.output, 'published-pair.json'), 'utf8'));
    expect(record.assets).toEqual(x.staged.assets);
    expect(record.actionCommit).toBe(x.f.action);
    expect(record.sourceCommit).toBe(x.f.source);
    expect(record.publicProof).toMatchObject({
      bytesVerified: true,
      qualificationVerified: true,
      releaseIntegrityVerified: true,
    });
    const log = readFileSync(x.ghLog, 'utf8')
      .trim()
      .split('\n')
      .map((s) => JSON.parse(s));
    expect(log.filter((l: any) => l.args[0] === 'attestation')).toHaveLength(2);
    expect(
      log.filter((l: any) => l.args[0] === 'release').map((l: any) => l.args.slice(0, 3)),
    ).toEqual([
      ['release', 'verify', 'payload-' + x.input.releaseVersion],
      ['release', 'verify-asset', 'payload-' + x.input.releaseVersion],
    ]);
    expect(log.every((l: any) => !l.publisher && !l.protection)).toBe(true);
    const report = readFileSync(join(x.input.output, 'published-pair.json'), 'utf8');
    expect(report).not.toMatch(/SECRET_CANARY|PRIVATE-CANARY/);
    expect(sha256(report)).toBe(result.publishedSha256);
    const writes = x.state.writes.length;
    x.state.promotionRun.status = 'completed';
    x.state.promotionRun.conclusion = 'failure';
    await expect(
      run(x, x.again(), {
        RELEASE_OPERATION: 'recover-promote',
        GITHUB_RUN_ID: '702',
        GITHUB_RUN_ATTEMPT: '2',
      }),
    ).resolves.toEqual(result);
    expect(x.state.writes).toHaveLength(writes);
  });
  test('an acknowledged intent can settle after a complete empty read without upload replay', async () => {
    const x = await fixture(true);
    const fetch = globalThis.fetch;
    let hidden = 0;
    vi.stubGlobal('fetch', async (url: string, options: RequestInit) => {
      const path = new URL(url);
      if (
        path.searchParams.get('name') === promotionIntentName(x.request) &&
        x.state.writes.length === 1 &&
        hidden++ === 0
      ) {
        expect(options.headers).toHaveProperty('Cache-Control', 'no-cache');
        return Response.json({ total_count: 0, artifacts: [] });
      }
      return fetch(url, options);
    });
    await expect(run(x)).resolves.toHaveProperty('releaseId', '801');
    expect(hidden).toBe(2);
    expect(x.state.writes.map((w: any) => w.method)).toEqual(['INTENT', 'PATCH', 'POST']);
  });
  test('persistent invisibility stops after six reads and leaves the reservation consumed', async () => {
    const x = await fixture();
    const fetch = globalThis.fetch;
    let reads = 0;
    let hide = true;
    vi.stubGlobal('fetch', async (url: string, options: RequestInit) => {
      if (
        hide &&
        x.state.writes.length === 1 &&
        new URL(url).searchParams.get('name') === promotionIntentName(x.request)
      ) {
        reads++;
        return Response.json({ total_count: 0, artifacts: [] });
      }
      return fetch(url, options);
    });
    const denied = await run(x).catch(promotionDiagnostic);
    expect(denied).toBe(
      'candidate_promotion_denied checkpoint=intent_readback outcome=upload_acknowledged code=promotion_intent_not_visible\n',
    );
    expect(reads).toBe(6);
    hide = false;
    await expect(run(x, x.again())).rejects.toThrow('promotion_recovery_incomplete');
    expect(x.state.writes.map((w: any) => w.method)).toEqual(['INTENT']);
  }, 15000);
  test('after upload, an inconsistent intent census is not treated as absence', async () => {
    const x = await fixture();
    const fetch = globalThis.fetch;
    let reads = 0;
    vi.stubGlobal('fetch', async (url: string, options: RequestInit) => {
      if (
        x.state.writes.length === 1 &&
        new URL(url).searchParams.get('name') === promotionIntentName(x.request)
      ) {
        reads++;
        return Response.json({ total_count: 1, artifacts: [] });
      }
      return fetch(url, options);
    });
    const denied = await run(x).catch(promotionDiagnostic);
    expect(denied).toBe(
      'candidate_promotion_denied checkpoint=intent_readback outcome=upload_acknowledged code=promotion_pagination_incomplete\n',
    );
    expect(reads).toBe(1);
    expect(x.state.writes.map((w: any) => w.method)).toEqual(['INTENT']);
  });
  test('a failure in the pre-publish checks confirms no attempt and preserves a bounded reason', async () => {
    const x = await fixture();
    x.state.hook = ({ path, state }: any) => {
      if (path.startsWith('/rulesets/') && state.writes.length === 1)
        state.ruleset.enforcement = 'disabled';
    };
    const denied = await run(x).catch(promotionDiagnostic);
    expect(denied).toBe(
      'candidate_promotion_denied checkpoint=pre_publish_checks outcome=not_attempted code=promotion_action_protection_denied\n',
    );
    expect(x.state.writes.map((w: any) => w.method)).toEqual(['INTENT']);
  });
  test('a refused publication records the HTTP outcome without printing the response or replaying the request', async () => {
    const x = await fixture();
    const fetch = globalThis.fetch;
    let requests = 0;
    vi.stubGlobal('fetch', async (url: string, options: RequestInit) => {
      if (options.method === 'PATCH') {
        requests++;
        return new Response('PRIVATE-RESPONSE-CANARY', { status: 403 });
      }
      return fetch(url, options);
    });
    const denied = await run(x).catch(promotionDiagnostic);
    expect(denied).toBe(
      'candidate_promotion_denied checkpoint=publish_readback outcome=http_403 code=promotion_payload_ref_missing\n',
    );
    expect(promotionDiagnostic(new Error('PRIVATE-ERROR-CANARY'))).toBe(
      'candidate_promotion_denied checkpoint=unknown outcome=not_attempted code=unknown\n',
    );
    await expect(run(x, x.again())).rejects.toThrow('promotion_recovery_incomplete');
    expect(requests).toBe(1);
    expect(x.state.writes.map((w: any) => w.method)).toEqual(['INTENT']);
  });
  test.each(['publish', 'tag'])(
    'lost committed %s reply reconciles exactly once',
    async (operation) => {
      const x = await fixture();
      x.state.failOperation = operation;
      await expect(run(x)).resolves.toHaveProperty('releaseId', '801');
      expect(x.state.writes.map((w: any) => w.method)).toEqual(['INTENT', 'PATCH', 'POST']);
    },
  );
  test.each(['publish', 'tag'])(
    'lost uncommitted %s reply consumes entire batch across runner loss',
    async (operation) => {
      const x = await fixture();
      x.state.failOperation = operation;
      x.state.failKind = 'absent';
      await expect(run(x)).rejects.toThrow();
      const count = x.state.writes.length;
      expect(
        x.state.intents.filter((a: any) => a.name === promotionIntentName(x.request)),
      ).toHaveLength(1);
      await expect(run(x, x.again(), { GITHUB_RUN_ID: '702' })).rejects.toThrow();
      expect(x.state.writes).toHaveLength(count);
      expect(x.state.consumer).toBeNull();
    },
  );
  test('unknown intent upload response never authorizes publication; retained fence prevents retry', async () => {
    const x = await fixture();
    x.state.intentUploadFail = true;
    await expect(run(x)).rejects.toThrow('promotion_intent_write_unknown');
    await expect(run(x, x.again())).rejects.toThrow('promotion_recovery_incomplete');
    expect(x.state.writes.map((w: any) => w.method)).toEqual(['INTENT']);
  });
  test.each(['publish', 'tag'])(
    'contradictory %s response is refused even if committed',
    async (operation) => {
      const x = await fixture();
      x.state.failOperation = operation;
      x.state.failKind = 'wrong-response';
      await expect(run(x)).rejects.toThrow();
      expect(
        x.state.writes.filter(
          (w: any) => w.method === (operation === 'publish' ? 'PATCH' : 'POST'),
        ),
      ).toHaveLength(1);
    },
  );
  test.each([
    'token',
    'observer-token',
    'alias',
    'activation',
    'approval',
    'environment',
    'expired',
    'stage-expired',
    'event',
    'operation',
    'source',
    'control',
    'channel',
    'visibility',
    'private',
  ])('authority refusal before any persistent write: %s', async (kind) => {
    const x = await fixture(),
      env: any = {};
    if (kind === 'token') env.R7_PUBLISH_TOKEN = '';
    if (kind === 'observer-token') env.R7_PROTECTION_TOKEN = '';
    if (kind === 'alias') env.R7_PUBLISH_TOKEN = x.env.GITHUB_TOKEN;
    if (kind === 'activation') env.R7_PUBLICATION_ENABLED = 'false';
    if (kind === 'approval') env.R7_PUBLISH_REQUEST_SHA256 = 'f'.repeat(64);
    if (kind === 'environment') x.state.publicationEnvironment.id = '799';
    if (kind === 'expired') x.request.validUntil = new Date(x.f.now - 1).toISOString();
    if (kind === 'stage-expired') {
      x.request.validUntil = new Date(x.f.now + 7200000).toISOString();
      vi.spyOn(Date, 'now').mockReturnValue(x.f.now + 3600001);
    }
    if (kind === 'event') env.GITHUB_EVENT_NAME = 'push';
    if (kind === 'operation') env.RELEASE_OPERATION = 'verify';
    if (kind === 'source') x.input.sourceCommit = x.f.workflow;
    if (kind === 'control') x.request.controlCommit = x.f.qualifier;
    if (kind === 'channel') x.request.channel = 'DRAFT';
    if (kind === 'visibility') x.state.repository.permissions.push = false;
    if (kind === 'private') x.state.repository.private = true;
    x.approved();
    await expect(run(x, x.input, env)).rejects.toThrow();
    expect(x.state.writes).toHaveLength(0);
  });
  test.each([
    'immutable-off',
    'immutable-unknown',
    'missing-ruleset',
    'disabled',
    'evaluate',
    'branch',
    'foreign',
    'nonmatching',
    'excluded',
    'missing-update',
    'missing-deletion',
    'bypass',
    'redacted',
    'update-parameter',
    'creation',
  ])('effective independent Action/payload protection refuses %s', async (kind) => {
    const x = await fixture(),
      s = x.state.ruleset;
    if (kind === 'immutable-off') x.state.immutable.enabled = false;
    if (kind === 'immutable-unknown') x.state.immutable = {};
    if (kind === 'missing-ruleset') x.state.ruleset = null;
    if (kind === 'disabled' || kind === 'evaluate') s.enforcement = kind;
    if (kind === 'branch') s.target = 'branch';
    if (kind === 'foreign') s.source = 'other/repo';
    if (kind === 'nonmatching') s.conditions.ref_name.include = ['refs/tags/v9-internal.*'];
    if (kind === 'excluded') s.conditions.ref_name.exclude = ['~ALL'];
    if (kind === 'missing-update') s.rules = [{ type: 'deletion' }];
    if (kind === 'missing-deletion') s.rules = [{ type: 'update' }];
    if (kind === 'bypass')
      s.bypass_actors = [{ actor_id: 1, actor_type: 'RepositoryRole', bypass_mode: 'always' }];
    if (kind === 'redacted') delete s.bypass_actors;
    if (kind === 'update-parameter')
      s.rules[0].parameters = { update_allows_fetch_and_merge: true };
    if (kind === 'creation') s.rules.push({ type: 'creation' });
    await expect(run(x)).rejects.toThrow();
    expect(x.state.writes).toHaveLength(0);
  });
  test.each([
    'archive',
    'raw-zip',
    'map',
    'provenance',
    'Q-failed',
    'expired-storage',
    'stage-record',
    'stage-fence',
    'stage-asset',
    'consumer-ref',
    'payload-ref',
  ])(
    'original authenticated evidence cannot be replaced by stored PASS or CI: %s',
    async (kind) => {
      const x = await fixture();
      if (kind === 'archive') writeFileSync(x.input.archivePath, 'wrong archive');
      if (kind === 'raw-zip') writeFileSync(x.input.qualificationArchivePath, 'wrong original ZIP');
      if (kind === 'map') writeFileSync(x.input.mapPath, '{}');
      if (kind === 'provenance') {
        x.f.cert.buildSignerDigest = 'f'.repeat(40);
        x.f.saveGh();
      }
      if (kind === 'Q-failed') x.f.qRun.conclusion = 'failure';
      if (kind === 'expired-storage') x.f.artifacts[0].expired = true;
      if (kind === 'stage-record') {
        x.request.stagedRecord.assets[0].id = '9999';
        x.request.stagedRecordSha256 = sha256(canonicalJson(x.request.stagedRecord));
        x.approved();
      }
      if (kind === 'stage-fence') x.state.intents = [];
      if (kind === 'stage-asset') [...x.state.assets.values()][0].bytes[0] ^= 1;
      if (kind === 'consumer-ref')
        x.state.consumer = {
          ref: 'refs/tags/' + x.input.releaseVersion,
          object: { type: 'commit', sha: x.f.action },
        };
      if (kind === 'payload-ref')
        x.state.payloadTag = {
          ref: 'refs/tags/payload-' + x.input.releaseVersion,
          object: { type: 'commit', sha: x.f.action },
        };
      await expect(run(x)).rejects.toThrow();
      expect(x.state.writes).toHaveLength(0);
    },
  );
  test.each([
    'unavailable',
    'release',
    'asset-id',
    'extra',
    'payload-archive',
    'action-asset',
    'finalized-pair.json',
    'qualification.zip',
    'action-payload-map.json',
    'candidate.json',
    'provenance-bundle.json',
    'runtime-bytes',
    'runtime-unavailable',
    'gh-release',
  ])('public usability failure blocks consumer tag: %s', async (kind) => {
    const x = await fixture();
    if (kind.startsWith('runtime-')) x.state.runtimeFault = kind.slice(8);
    else if (kind === 'gh-release') writeFileSync(x.ghFail, 'synthetic rejection');
    else if (kind === 'payload-archive')
      x.state.publicFault = x.request.stageRequest.pair.payload.archiveName;
    else if (kind === 'action-asset')
      x.state.publicFault = x.staged.assets.find(
        (a: any) => a.name.startsWith('action-') && a.name !== 'action-payload-map.json',
      ).name;
    else x.state.publicFault = kind;
    await expect(run(x)).rejects.toThrow();
    expect(x.state.writes.map((w: any) => w.method)).toEqual(['INTENT', 'PATCH']);
    expect(x.state.consumer).toBeNull();
    const count = x.state.writes.length;
    await expect(run(x, x.again())).rejects.toThrow();
    expect(x.state.writes).toHaveLength(count);
  });
  test('publication protection drift after publish denies tag and cannot be silently accepted', async () => {
    const x = await fixture();
    x.state.hook = ({ path }: any) => {
      if (path === '/immutable-releases' && !x.state.releases[0].draft)
        x.state.ruleset.bypass_actors = [{ actor_id: 1 }];
    };
    await expect(run(x)).rejects.toThrow('promotion_action_protection_denied');
    expect(x.state.writes.map((w: any) => w.method)).toEqual(['INTENT', 'PATCH']);
  });
  test('complete recovery still rejects moved Action refs, mutable metadata and expired retained fence', async () => {
    const x = await fixture();
    await run(x);
    const count = x.state.writes.length;
    x.state.consumer.object.sha = x.f.source;
    await expect(run(x, x.again())).rejects.toThrow('promotion_action_ref_drift');
    x.state.consumer.object.sha = x.f.action;
    x.state.releases[0].prerelease = false;
    await expect(run(x, x.again())).rejects.toThrow('stage_foreign_release');
    x.state.releases[0].prerelease = true;
    x.state.intents.find((a: any) => a.id === '602').expired = true;
    await expect(run(x, x.again())).rejects.toThrow('stage_intent_identity_denied');
    expect(x.state.writes).toHaveLength(count);
  });
  test('closed canonical request covers nested serialization and rejects extensions, duplicate fields, oversize and fresh-approval reuse', async () => {
    const x = await fixture();
    expect(x.input.promotionRequestBytes.length).toBeLessThan(PROMOTION_LIMITS.request);
    const original = x.input.promotionRequestBytes;
    expect(parsePromotionRequest(original, sha256(original))).toEqual(x.request);
    for (const bytes of [
      Buffer.from(canonicalJson({ ...x.request, extra: true })),
      Buffer.from(
        original.toString().replace('"formatVersion":1', '"formatVersion":1,"formatVersion":1'),
      ),
      Buffer.alloc(PROMOTION_LIMITS.request + 1, 32),
    ])
      expect(() => parsePromotionRequest(bytes, sha256(bytes))).toThrow();
    x.request.approvalId = x.request.stageRequest.approvalId;
    x.approved();
    expect(() =>
      parsePromotionRequest(x.input.promotionRequestBytes, x.env.R7_PUBLISH_REQUEST_SHA256),
    ).toThrow('promotion_fresh_approval_required');
    expect(x.state.writes).toHaveLength(0);
  });
});
