import { readFileSync, rmSync, writeFileSync, mkdirSync, symlinkSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  stageCandidate,
  singleRawFile,
  verifyStagedCandidate,
} from '../../scripts/release/stage-candidate.mjs';
import { canonicalJson, sha256 } from '../../scripts/release/build-payload.format.mjs';
import {
  intentName,
  parseStageRequest,
  parseCompletionRequest,
} from '../../scripts/release/stage-candidate.format.mjs';
import { stagingFixture } from './staging.fixtures.mjs';
import * as staging from '../../scripts/release/stage-candidate.mjs';
const roots: string[] = [];
describe('fixed thirteen / single ZIP finalization', () => {
  async function setup(): Promise<any> {
    const x = await stagingFixture(vi, { finish: true });
    roots.push(x.f.root);
    return x;
  }
  const finish = (x: any, env = {}, transport = x.transport) =>
    staging.finishStageCandidate(x.input, { ...x.env, ...env }, { transport });
  const inputRecord = (x: any) => {
    const expectedRecordBytes = readFileSync(join(x.input.output, 'staged-pair.json'));
    return { ...x.input, expectedRecordBytes, expectedRecordSha256: sha256(expectedRecordBytes) };
  };
  test('adopts actual thirteen with two failed histories, writes only claim plus ZIP and requires new creator success', async () => {
    const x = await setup(),
      before = new Map([...x.state.assets].map(([id, a]: any) => [id, sha256(a.bytes)]));
    x.state.faultAt = 1; // ZIP committed, response lost: exactly one POST, GET reconciliation.
    await finish(x);
    expect(x.state.writes.map((w: any) => w.method)).toEqual(['INTENT', 'POST']);
    expect(x.state.writes[1].path).toBe('/releases/801/assets');
    for (const [id, hash] of before) expect(sha256(x.state.assets.get(id).bytes)).toBe(hash);
    const input = inputRecord(x);
    expect(JSON.parse(input.expectedRecordBytes.toString()).formatVersion).toBe(3);
    await expect(
      verifyStagedCandidate(input, { ...x.env }, { transport: x.transport }),
    ).rejects.toThrow();
    Object.assign(x.state.finishRun, { status: 'completed', conclusion: 'success' });
    Object.assign(x.state.finishJob, { status: 'completed', conclusion: 'success' });
    await expect(
      verifyStagedCandidate(input, { ...x.env }, { transport: x.transport }),
    ).resolves.toHaveProperty('releaseId', '801');
    expect(x.state.completionRun.conclusion).toBe('failure');
    expect(x.state.stageRun.conclusion).toBe('failure');
  }, 15000);
  test.each(['id', 'bytes', 'missing', 'extra'])(
    'refuses fixed snapshot %s before new writes',
    async (kind) => {
      const x = await setup(),
        a = [...x.state.assets.values()][0];
      if (kind === 'id') a.id = '99999';
      if (kind === 'bytes') a.bytes = Buffer.alloc(a.bytes.length, 0);
      if (kind === 'missing') x.state.assets.delete(a.id);
      if (kind === 'extra') x.state.assets.set('99999', { ...a, id: '99999', name: 'foreign' });
      await expect(finish(x)).rejects.toThrow();
      expect(x.state.writes).toHaveLength(0);
    },
    15000,
  );
  test.each(['claim', 'zip'])('unknown %s stops without replay or owner transfer', async (kind) => {
    const x = await setup();
    if (kind === 'zip') {
      x.state.faultAt = 1;
      x.state.fault = 'absent';
    } else x.state.fenceUploadFail = true;
    await expect(finish(x)).rejects.toThrow();
    const count = x.state.writes.length;
    await expect(finish(x)).rejects.toThrow();
    await expect(finish(x, { GITHUB_RUN_ID: '506' })).rejects.toThrow();
    expect(x.state.writes).toHaveLength(count);
    expect(x.state.writes.filter((w: any) => w.method === 'POST')).toHaveLength(
      kind === 'zip' ? 1 : 0,
    );
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

describe('dedicated completion of a failed empty draft', () => {
  async function setup(completionParent = 'r3'): Promise<any> {
    const x = await stagingFixture(vi, { completion: true, completionParent });
    roots.push(x.f.root);
    return x;
  }
  const complete = (x: any, extra = {}, transport = x.transport) =>
    staging.completeStageCandidate(x.input, { ...x.env, ...extra }, { transport });
  function success(x: any) {
    Object.assign(x.state.completionRun, { status: 'completed', conclusion: 'success' });
    Object.assign(x.state.completionJob, { status: 'completed', conclusion: 'success' });
  }
  function recordInput(x: any, change: (record: any) => void = () => {}) {
    const r = JSON.parse(readFileSync(join(x.input.output, 'staged-pair.json'), 'utf8'));
    change(r);
    const bytes = Buffer.from(canonicalJson(r));
    return { ...x.input, expectedRecordBytes: bytes, expectedRecordSha256: sha256(bytes) };
  }
  test('completion request remains closed, canonical, finite and tied to its original failed request', async () => {
    const x = await setup(),
      c = x.completionRequest;
    for (const value of [
      { ...c, endpoint: 'https://foreign.invalid' },
      { ...c, validUntil: new Date(Date.parse(c.validUntil) + 1).toISOString() },
      { ...c, origin: { ...c.origin, runAttempt: '2' } },
      { ...c, origin: { ...c.origin, controlCommit: x.f.source } },
    ]) {
      const bytes = Buffer.from(canonicalJson(value));
      expect(() => parseCompletionRequest(bytes, sha256(bytes))).toThrow();
    }
    for (const bytes of [Buffer.alloc(32769), Buffer.from('{"kind":1,"kind":1}')])
      expect(() => parseCompletionRequest(bytes, sha256(bytes))).toThrow();
    expect(x.state.writes).toHaveLength(0);
  });
  test.each(['r3', 'q', 'internal3'])(
    'dedicated completion writes one new claim and fourteen original assets with two genuine producers for %s',
    async (completionParent) => {
      const x = await setup(completionParent);
      const old = Buffer.from(x.state.intentBytes.get('601'));
      await expect(complete(x)).resolves.toHaveProperty('releaseId', '801');
      expect(x.state.writes.map((w: any) => w.method)).toEqual([
        'INTENT',
        ...Array(14).fill('POST'),
      ]);
      expect(x.state.writes.some((w: any) => w.path.endsWith('/releases'))).toBe(false);
      expect(x.state.intentBytes.get('601')).toEqual(old);
      expect(JSON.parse(old.toString()).operations).toHaveLength(15);
      expect(JSON.parse(x.state.intentBytes.get('602').toString()).operations).toHaveLength(14);
      const input = recordInput(x);
      const record = JSON.parse(input.expectedRecordBytes.toString());
      expect(record).toMatchObject({
        formatVersion: 2,
        intent: { producer: { runId: '501' } },
        completion: { intent: { producer: { runId: '503' } } },
      });
      await expect(
        verifyStagedCandidate(input, { ...x.env }, { transport: x.transport }),
      ).rejects.toThrow();
      success(x);
      await expect(
        verifyStagedCandidate(input, { ...x.env }, { transport: x.transport }),
      ).resolves.toHaveProperty('releaseId', '801');
      expect(readFileSync(join(x.input.output, 'staged-pair.json'), 'utf8')).not.toMatch(
        /SECRET_CANARY|PRIVATE-CANARY/,
      );
    },
  );
  test.each(['mixed-source', 'mixed-workflow', 'mixed-internal3-workflow'])(
    'refuses reviewed source/workflow cross-pair %s before any SDK download or write',
    async (completionParent) => {
      const x = await setup(completionParent);
      const error = await complete(x).catch((e: unknown) => e);
      expect(staging.stagingDiagnostic(error)).toContain('code=completion_source_denied');
      expect(x.state.downloads).toHaveLength(0);
      expect(x.state.writes).toHaveLength(0);
    },
  );
  test.each([
    'missing',
    'foreign-owner',
    'attempt2',
    'reviewer',
    'environment',
    'rejected',
    'duplicate',
  ])('refuses owner %s before any SDK download or write', async (kind) => {
    const x = await setup();
    const extra: any = {};
    if (kind === 'missing') x.state.approvals = [];
    if (kind === 'foreign-owner')
      x.state.approvals[0].comment = x.state.approvals[0].comment.replace('503', '504');
    if (kind === 'attempt2') extra.GITHUB_RUN_ATTEMPT = '2';
    if (kind === 'reviewer') x.state.approvals[0].user.id = 999;
    if (kind === 'environment') x.state.approvals[0].environments[0].id = '999';
    if (kind === 'rejected') x.state.approvals[0].state = 'rejected';
    if (kind === 'duplicate') x.state.approvals.push({ ...x.state.approvals[0] });
    await expect(complete(x, extra)).rejects.toThrow();
    expect(x.state.downloads).toHaveLength(0);
    expect(x.state.writes).toHaveLength(0);
  });
  test.each(['absent', 'lost', 'wrong-id', 'foreign-producer'])(
    'new SDK claim %s consumes the batch without assets or owner transfer',
    async (fault) => {
      const x = await setup();
      const upload = vi.fn(async (...args: any[]) => {
        if (fault === 'absent') throw new Error('unknown');
        if (fault === 'foreign-producer')
          x.state.uploadRun = { ...x.state.completionRun, id: '999' };
        const id = await (x.transport.upload as any)(...args);
        if (fault === 'lost') throw new Error('unknown');
        return fault === 'wrong-id' ? id + '9' : id;
      });
      const transport = { ...x.transport, upload };
      await expect(complete(x, {}, transport)).rejects.toThrow();
      await expect(complete(x, {}, transport)).rejects.toThrow();
      await expect(complete(x, { GITHUB_RUN_ID: '504' }, transport)).rejects.toThrow();
      expect(upload).toHaveBeenCalledTimes(1);
      expect(x.state.writes.filter((w: any) => w.method === 'POST')).toHaveLength(0);
    },
  );
  test.each([1, 2])(
    'an existing supplementary name with %s foreign artifacts is never claimed again',
    async (count) => {
      const x = await setup();
      for (let n = 0; n < count; n++)
        x.state.intents.push({
          ...x.state.intents[0],
          id: String(602 + n),
          name: `r7-p4-completion-intent-${x.input.releaseVersion}.json`,
        });
      await expect(complete(x)).rejects.toThrow();
      expect(x.state.writes).toHaveLength(0);
    },
  );
  test.each(['log', 'intent', 'descriptor', 'nonempty'])(
    'refuses original parent drift %s before new claim',
    async (kind) => {
      const x = await setup();
      if (kind === 'log') writeFileSync(x.parentLogPath, 'SYNTHETIC wrong original log');
      if (kind === 'intent') x.state.intentBytes.set('601', Buffer.from('{}'));
      if (kind === 'descriptor') {
        x.completionRequest.descriptorSha256 = 'f'.repeat(64);
        x.completionApproved();
      }
      if (kind === 'nonempty') x.state.assets.set('999', { id: '999', name: 'foreign' });
      await expect(complete(x)).rejects.toThrow();
      expect(x.state.writes).toHaveLength(0);
    },
  );
  test('lost committed asset response advances only to unsent assets; uncommitted failure cannot resume', async () => {
    const x = await setup();
    x.state.faultAt = 2;
    await expect(complete(x)).resolves.toHaveProperty('releaseId', '801');
    expect(x.state.writes.filter((w: any) => w.method === 'POST')).toHaveLength(14);
    const y = await setup();
    y.state.faultAt = 2;
    y.state.fault = 'absent';
    await expect(complete(y)).rejects.toThrow();
    const count = y.state.writes.length;
    await expect(complete(y)).rejects.toThrow();
    expect(y.state.writes).toHaveLength(count);
    expect(count).toBe(3);
  });
  test('deadline observed during completion stops the next reserved upload', async () => {
    const x = await setup();
    x.state.postReadHook = () => {
      if (x.state.writes.length === 2)
        vi.spyOn(Date, 'now').mockReturnValue(Date.parse(x.request.validUntil) + 1);
    };
    await expect(complete(x)).rejects.toThrow();
    expect(x.state.writes.filter((w: any) => w.method === 'POST')).toHaveLength(1);
  });
  test.each(['downgrade', 'swapped-producer', 'lost-approval'])(
    'external evidence refuses %s with no new application',
    async (kind) => {
      const x = await setup();
      await complete(x);
      success(x);
      const input = recordInput(x, (record) => {
        if (kind === 'downgrade') {
          record.formatVersion = 1;
          delete record.completion;
        }
        if (kind === 'swapped-producer') record.completion.intent.producer = record.intent.producer;
      });
      if (kind === 'lost-approval') x.state.approvals = [];
      const count = x.state.writes.length;
      await expect(
        verifyStagedCandidate(input, { ...x.env }, { transport: x.transport }),
      ).rejects.toThrow();
      expect(x.state.writes).toHaveLength(count);
    },
  );
});
async function fixture() {
  const x = await stagingFixture(vi);
  roots.push(x.f.root);
  return x;
}
const run = (x: any, input = x.input, extra = {}) =>
  stageCandidate(input, { ...x.env, ...extra }, { transport: x.transport, delay: async () => {} });

describe('P4 synthetic qualified original staging and durable at-most-once recovery', () => {
  test('composes full P3 gate then uploads exactly fourteen original assets and adopts exact IDs read-only', async () => {
    const x = await fixture();
    const original = [
      x.input.archivePath,
      x.input.candidatePath,
      x.input.mapPath,
      x.input.bundlePath,
      x.input.qualificationArchivePath,
    ].map((p) => sha256(readFileSync(p)));
    const result = await run(x);
    expect(x.state.writes.map((w) => w.method)).toEqual(['INTENT', ...Array(15).fill('POST')]);
    expect(x.state.assets.size).toBe(14);
    expect(x.state.releases[0]).toMatchObject({
      draft: true,
      prerelease: true,
      target_commitish: x.f.source,
      make_latest: 'false',
      generate_release_notes: false,
    });
    const record = JSON.parse(readFileSync(join(x.input.output, 'staged-pair.json'), 'utf8'));
    expect(record.descriptor.pairSha256).toBe(x.request.pairSha256);
    expect(record.assets.map((a: any) => a.id)).toHaveLength(14);
    expect(x.state.intentBytes.get('601').toString()).not.toContain('SECRET_CANARY');
    expect(readFileSync(join(x.input.output, 'staged-pair.json'), 'utf8')).not.toContain(
      'SECRET_CANARY',
    );
    const uploaded = new Map([...x.state.assets.values()].map((a: any) => [a.name, a.bytes]));
    expect(uploaded.get(x.f.p.receipt.archiveName)).toEqual(readFileSync(x.input.archivePath));
    expect(uploaded.get('qualification.zip')).toEqual(
      readFileSync(x.input.qualificationArchivePath),
    );
    expect(uploaded.get('action-payload-map.json')).toEqual(readFileSync(x.input.mapPath));
    expect(original).toEqual(
      [
        x.input.archivePath,
        x.input.candidatePath,
        x.input.mapPath,
        x.input.bundlePath,
        x.input.qualificationArchivePath,
      ].map((p) => sha256(readFileSync(p))),
    );
    x.state.stageRun.status = 'completed';
    x.state.stageRun.conclusion = 'failure';
    const writes = x.state.writes.length;
    await expect(
      run(x, x.again(), {
        RELEASE_OPERATION: 'recover-stage',
        GITHUB_RUN_ID: '502',
        GITHUB_RUN_ATTEMPT: '3',
      }),
    ).resolves.toEqual(result);
    expect(x.state.writes).toHaveLength(writes);
    expect(
      x.state.reads
        .filter((r) => r.path.startsWith('/releases'))
        .every((r) => r.auth === 'Bearer WRITE_SECRET_CANARY'),
    ).toBe(true);
  });
  test.each(Array.from({ length: 15 }, (_, n) => n + 1))(
    'lost committed reply at mutation %s reconciles once without POST replay',
    async (n) => {
      const x = await fixture();
      x.state.faultAt = n;
      await expect(run(x)).resolves.toHaveProperty('releaseId', '801');
      expect(x.state.writes.filter((w) => w.method === 'POST')).toHaveLength(15);
    },
  );
  test('allows a committed draft to appear in a subsequent exact census without replay', async () => {
    const x = await fixture();
    x.state.faultAt = 1;
    x.state.hiddenReleaseReads = 2;
    const delay = vi.fn(async (_interval: number) => {});
    await expect(
      stageCandidate(x.input, x.env, { transport: x.transport, delay }),
    ).resolves.toHaveProperty('releaseId', '801');
    expect(delay.mock.calls).toEqual([[250], [500]]);
    expect(
      x.state.writes.filter((w: any) => w.method === 'POST' && w.path === '/releases'),
    ).toHaveLength(1);
    expect(x.state.writes.filter((w: any) => w.method === 'POST')).toHaveLength(15);
  });
  test('waits for the one acknowledged intent to appear before starting the release writes', async () => {
    const x = await fixture();
    const download = vi.spyOn(x.transport, 'download');
    const delay = vi.fn(async (_interval: number) => {
      expect(x.state.writes.map((w: any) => w.method)).toEqual(['INTENT']);
    });
    x.state.hiddenIntentReads = 2;
    await expect(
      stageCandidate(x.input, { ...x.env }, { transport: x.transport, delay }),
    ).resolves.toHaveProperty('releaseId', '801');
    expect(delay.mock.calls).toEqual([[250], [500]]);
    expect(download).toHaveBeenCalledExactlyOnceWith(
      x.state.intents[0],
      true,
      expect.any(Number),
      true,
    );
    expect(x.state.writes.map((w: any) => w.method)).toEqual(['INTENT', ...Array(15).fill('POST')]);
  });
  test('an acknowledged intent still absent at the readback limit fences all release writes', async () => {
    const x = await fixture();
    const delay = vi.fn(async (_interval: number) => {});
    x.state.hiddenIntentReads = 8;
    await expect(
      stageCandidate(x.input, { ...x.env }, { transport: x.transport, delay }),
    ).rejects.toThrow('stage_intent_not_visible');
    expect(delay.mock.calls).toEqual([[250], [500], [1000], [2000], [4000], [8000], [12000]]);
    expect(x.state.writes.map((w: any) => w.method)).toEqual(['INTENT']);
    await expect(run(x, x.again())).rejects.toThrow('stage_recovery_incomplete');
    expect(x.state.writes.map((w: any) => w.method)).toEqual(['INTENT']);
  });
  test('checks the acknowledged producer and exact metadata bytes before using current-job lookup', async () => {
    const x = await fixture();
    const upload = x.transport.upload;
    const download = vi.spyOn(x.transport, 'download');
    x.transport.upload = async (...args: Parameters<typeof upload>) => {
      const id = await upload(...args);
      x.state.intents[0].digest = 'sha256:' + '0'.repeat(64);
      return id;
    };
    await expect(run(x)).rejects.toThrow('stage_intent_transport_drift');
    expect(download).not.toHaveBeenCalled();
    expect(x.state.writes.map((w: any) => w.method)).toEqual(['INTENT']);
  });
  test('reads a newly acknowledged intent via the scoped SDK when the REST download is unavailable', async () => {
    const x = await fixture();
    const requests: Array<{ method?: string; path?: string; body: unknown; authorized: boolean }> =
      [];
    const claimedScope = {
      workflow_run_backend_id: 'synthetic-run',
      workflow_job_run_backend_id: 'synthetic-job',
    };
    const token =
      'e30.' +
      Buffer.from(JSON.stringify({ scp: 'Actions.Results:synthetic-run:synthetic-job' })).toString(
        'base64url',
      ) +
      '.fixture';
    let checks = 0;
    const server = createServer(async (request, response) => {
      const body = [];
      for await (const chunk of request) body.push(chunk);
      requests.push({
        method: request.method,
        path: request.url,
        body: body.length ? JSON.parse(Buffer.concat(body).toString('utf8')) : null,
        authorized: request.headers.authorization === 'Bearer ' + token,
      });
      const artifact = x.state.intents[0];
      if (request.url === '/blob') {
        response.setHeader('content-disposition', 'attachment; filename="intent.json"');
        response.end(x.state.intentBytes.get(artifact.id));
      } else {
        response.setHeader('content-type', 'application/json');
        if (request.url?.endsWith('/ListArtifacts')) {
          const artifacts =
            ++checks === 1
              ? []
              : [
                  {
                    ...claimedScope,
                    name: artifact.name,
                    database_id: artifact.id,
                  },
                ];
          response.end(JSON.stringify({ artifacts }));
        } else if (request.url?.endsWith('/GetSignedArtifactURL')) {
          const port = (server.address() as AddressInfo).port;
          response.end(JSON.stringify({ signed_url: 'http://127.0.0.1:' + port + '/blob' }));
        } else {
          response.statusCode = 404;
          response.end('{}');
        }
      }
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
      const scratch = join(x.f.root, 'new-intent-sdk');
      mkdirSync(scratch);
      const transport = {
        upload: x.transport.upload,
        download: staging.artifactTransport(scratch, {
          ...x.env,
          ACTIONS_RESULTS_URL: base,
          ACTIONS_RUNTIME_TOKEN: token,
          GITHUB_API_URL: base,
          GITHUB_SERVER_URL: 'https://github.com',
          NO_PROXY: '127.0.0.1',
        }).download,
      };
      const delay = vi.fn(async (_interval: number) => {});
      await expect(
        stageCandidate(x.input, { ...x.env }, { transport, delay }),
      ).resolves.toHaveProperty('releaseId', '801');
      expect(delay.mock.calls).toEqual([[250]]);
      expect(requests.map(({ method, path }) => [method, path?.split('/').at(-1)])).toEqual([
        ['POST', 'ListArtifacts'],
        ['POST', 'ListArtifacts'],
        ['POST', 'GetSignedArtifactURL'],
        ['GET', 'blob'],
      ]);
      for (const request of requests.slice(0, 2)) {
        expect(request.body).toEqual({ ...claimedScope, id_filter: '601' });
        expect(request.authorized).toBe(true);
      }
      expect(requests[2].body).toEqual({ ...claimedScope, name: x.state.intents[0].name });
      expect(requests[2].authorized).toBe(true);
      expect(requests[3].authorized).toBe(false);
      expect(x.state.writes.map((w: any) => w.method)).toEqual([
        'INTENT',
        ...Array(15).fill('POST'),
      ]);
    } finally {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    }
  }, 15000);
  test.each(Array.from({ length: 15 }, (_, n) => n + 1))(
    'unknown uncommitted reply at mutation %s remains fenced after restart',
    async (n) => {
      const x = await fixture();
      x.state.faultAt = n;
      x.state.fault = 'absent';
      await expect(run(x)).rejects.toThrow();
      const writes = x.state.writes.length;
      expect(writes).toBe(n + 1);
      expect(x.state.intents).toHaveLength(1);
      await expect(
        run(x, x.again(), { GITHUB_RUN_ID: '502', GITHUB_RUN_ATTEMPT: '1' }),
      ).rejects.toThrow();
      expect(x.state.writes).toHaveLength(writes);
    },
  );
  test.each([
    'missing-token',
    'approval',
    'activation',
    'environment',
    'wrong-env-id',
    'expired',
    'wrong-control',
    'wrong-source',
    'readonly-visibility',
    'wrong-operation',
    'aliased-read-token',
  ])('denies authority before any persistent write: %s', async (kind) => {
    const x = await fixture(),
      e: any = {};
    if (kind === 'missing-token') e.R7_STAGING_TOKEN = '';
    if (kind === 'approval') e.R7_STAGE_REQUEST_SHA256 = 'f'.repeat(64);
    if (kind === 'activation') e.R7_STAGING_ENABLED = 'false';
    if (kind === 'environment') x.state.environment = null;
    if (kind === 'wrong-env-id') x.state.environment.id = '799';
    if (kind === 'expired') {
      x.request.validUntil = new Date(x.f.now - 1000).toISOString();
      x.approved();
    }
    if (kind === 'wrong-control') {
      x.request.controlCommit = x.f.action;
      x.approved();
    }
    if (kind === 'wrong-source') x.input.sourceCommit = x.f.workflow;
    if (kind === 'readonly-visibility') x.state.repository.permissions.push = false;
    if (kind === 'wrong-operation') e.RELEASE_OPERATION = 'prepare';
    if (kind === 'aliased-read-token') e.GITHUB_TOKEN = x.env.R7_STAGING_TOKEN;
    await expect(run(x, x.input, e)).rejects.toThrow();
    expect(x.state.writes).toHaveLength(0);
  });
  test.each([
    'B',
    'candidate',
    'map',
    'bundle',
    'pair',
    'zip',
    'receipt',
    'Q',
    'expired-storage',
    'qualifier-failed',
    'wrong-cert',
    'saved-pass',
  ])('full P3 gate refuses original qualification drift before intent upload: %s', async (kind) => {
    const x = await fixture();
    const paths: any = {
      B: 'archivePath',
      candidate: 'candidatePath',
      map: 'mapPath',
      bundle: 'bundlePath',
      pair: 'pairPath',
      zip: 'qualificationArchivePath',
    };
    if (paths[kind]) writeFileSync(x.input[paths[kind]], '{}');
    if (kind === 'receipt') {
      x.request.receiptSha256 = 'f'.repeat(64);
      x.approved();
    }
    if (kind === 'Q') {
      x.request.qualifierCommit = x.f.action;
      x.approved();
    }
    if (kind === 'expired-storage') x.f.artifacts[0].expired = true;
    if (kind === 'qualifier-failed') x.f.qRun.conclusion = 'failure';
    if (kind === 'wrong-cert') {
      x.f.cert.runnerEnvironment = 'self-hosted';
      x.f.saveGh();
    }
    if (kind === 'saved-pass') {
      rmSync(x.input.qualificationArchivePath);
      writeFileSync(join(x.f.root, 'PASS.json'), '{"qualified":true}');
    }
    await expect(run(x)).rejects.toThrow();
    expect(x.state.writes).toHaveLength(0);
  });
  test('write token is erased before the actual gh child inherits ambient variables', async () => {
    const x = await fixture();
    writeFileSync(
      join(x.f.bin, 'gh'),
      `#!${process.execPath}\nimport fs from 'node:fs';\nif(process.env.R7_STAGING_TOKEN){process.exit(99);}if(process.argv[2]==='--version')console.log('gh version 2.103.3 (synthetic)');else process.stdout.write(fs.readFileSync(${JSON.stringify(join(x.f.root, 'gh-result.json'))}));\n`,
    );
    vi.stubEnv('R7_STAGING_TOKEN', 'WRITE_SECRET_CANARY');
    await expect(run(x)).resolves.toHaveProperty('releaseId');
    expect(process.env.R7_STAGING_TOKEN).toBeUndefined();
  });
  test.each(['starter', 'wrong-response-id', 'malformed'])(
    'write reply %s never causes replay/delete/replacement',
    async (fault) => {
      const x = await fixture();
      x.state.faultAt = 2;
      x.state.fault = fault;
      if (fault === 'malformed') await expect(run(x)).resolves.toHaveProperty('releaseId');
      else await expect(run(x)).rejects.toThrow();
      expect(x.state.writes.filter((w) => w.method === 'POST').length).toBeLessThanOrEqual(15);
      expect(x.state.writes.every((w) => ['POST', 'INTENT'].includes(w.method))).toBe(true);
    },
  );
  test('lost durable-intent reply never authorizes initial release write, subsequent invocation stays read-only', async () => {
    const x = await fixture();
    x.state.fenceUploadFail = true;
    await expect(run(x)).rejects.toThrow('stage_intent_write_unknown');
    await expect(run(x, x.again())).rejects.toThrow('stage_recovery_incomplete');
    expect(x.state.writes).toHaveLength(1);
  });
  test('a durable local execution claim prevents a second uploader invocation after uncertain intent failure', async () => {
    const x = await fixture(),
      upload = vi.fn(async () => {
        throw new Error('unknown');
      });
    const adapters = { transport: { ...x.transport, upload } };
    await expect(stageCandidate(x.input, { ...x.env }, adapters)).rejects.toThrow(
      'stage_intent_write_unknown',
    );
    await expect(stageCandidate(x.again(), { ...x.env }, adapters)).rejects.toThrow();
    expect(upload).toHaveBeenCalledTimes(1);
    expect(x.state.writes).toHaveLength(0);
  });
  test('expiry observed during pre-read stops before the next reserved POST', async () => {
    const x = await fixture();
    x.request.validUntil = new Date(x.f.now + 600000).toISOString();
    x.approved();
    x.state.postReadHook = () => {
      if (x.state.writes.length === 2) vi.spyOn(Date, 'now').mockReturnValue(x.f.now + 600001);
    };
    await expect(run(x)).rejects.toThrow('stage_authority_expired');
    expect(x.state.writes.map((w) => w.method)).toEqual(['INTENT', 'POST']);
  });
  test('P5 read-only verifier binds independently selected staged-record bytes/hash and full original evidence', async () => {
    const x = await fixture();
    await run(x);
    const bytes = readFileSync(join(x.input.output, 'staged-pair.json'));
    const input = { ...x.again(), expectedRecordBytes: bytes, expectedRecordSha256: sha256(bytes) };
    const before = x.state.writes.length;
    await expect(
      verifyStagedCandidate(input, { ...x.env }, { transport: x.transport }),
    ).resolves.toHaveProperty('releaseId', '801');
    const record = JSON.parse(bytes.toString());
    record.releaseId = '1999';
    const changed = Buffer.from(canonicalJson(record));
    await expect(
      verifyStagedCandidate(
        { ...x.again(), expectedRecordBytes: changed, expectedRecordSha256: sha256(changed) },
        { ...x.env },
        { transport: x.transport },
      ),
    ).rejects.toThrow('stage_record_drift');
    expect(x.state.writes).toHaveLength(before);
  });
  test.each([
    'extra',
    'duplicate-name',
    'zero',
    'digest',
    'bytes',
    'id',
    'foreign-url',
    'published',
    'foreign-body',
    'duplicate-release',
    'missing-fence',
    'duplicate-fence',
    'expired-fence',
    'foreign-run',
    'payload-tag',
    'consumer-tag',
  ])('exact remote adoption refuses conflicting state without mutations: %s', async (kind) => {
    const x = await fixture();
    await run(x);
    const a: any = [...x.state.assets.values()][0];
    if (kind === 'extra') x.state.assets.set('1999', { ...a, id: '1999', name: 'unexpected' });
    if (kind === 'duplicate-name') {
      const other: any = [...x.state.assets.values()][1];
      other.name = a.name;
    }
    if (kind === 'zero') a.size = 0;
    if (kind === 'digest') a.digest = 'sha256:' + 'f'.repeat(64);
    if (kind === 'bytes') a.bytes = Buffer.alloc(a.size, 1);
    if (kind === 'id') a.id = [...x.state.assets.values()][1].id;
    if (kind === 'foreign-url') a.url = 'https://evil.invalid/asset';
    if (kind === 'published') x.state.releases[0].draft = false;
    if (kind === 'foreign-body') x.state.releases[0].body = '{}';
    if (kind === 'duplicate-release') x.state.releases.push({ ...x.state.releases[0], id: '802' });
    if (kind === 'missing-fence') x.state.intents.length = 0;
    if (kind === 'duplicate-fence') x.state.intents.push({ ...x.state.intents[0], id: '602' });
    if (kind === 'expired-fence') x.state.intents[0].expired = true;
    if (kind === 'foreign-run') x.state.stageRun.event = 'pull_request';
    if (kind === 'payload-tag')
      x.state.payloadTag = {
        ref: 'refs/tags/payload-' + x.input.releaseVersion,
        object: { type: 'commit', sha: x.f.action },
      };
    if (kind === 'consumer-tag') x.state.consumer = { ref: 'refs/tags/' + x.input.releaseVersion };
    const writes = x.state.writes.length;
    await expect(run(x, x.again())).rejects.toThrow();
    expect(x.state.writes).toHaveLength(writes);
  });
  test('rejects canonical request extension/duplicate/oversize and raw directory symlink or multiple files', async () => {
    const x = await fixture();
    for (const bytes of [
      Buffer.from('{}'),
      Buffer.from('{"x":1,"x":2}'),
      Buffer.alloc(32769),
      Buffer.from(canonicalJson({ ...x.request, endpoint: 'https://evil.invalid' })),
    ])
      expect(() => parseStageRequest(bytes, sha256(bytes))).toThrow();
    const d = join(x.f.root, 'raw');
    mkdirSync(d);
    writeFileSync(join(d, 'arbitrary-name'), 'original');
    await expect(singleRawFile(d, sha256('original'), 100)).resolves.toMatchObject({
      bytes: Buffer.from('original'),
    });
    writeFileSync(join(d, 'extra'), 'extra');
    await expect(singleRawFile(d, sha256('original'), 100)).rejects.toThrow();
    rmSync(join(d, 'extra'));
    rmSync(join(d, 'arbitrary-name'));
    symlinkSync(x.input.archivePath, join(d, 'link'));
    await expect(singleRawFile(d, sha256('original'), 100)).rejects.toThrow();
    expect(intentName(x.request)).toMatch(/^r7-p4-intent-v.*\.json$/);
  });
});
