import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalJson, sha256 } from '../../scripts/release/build-payload.format.mjs';
import { REPOSITORY, REPOSITORY_ID, WORKFLOW } from '../../scripts/release/candidate.mjs';
import { finalizeCandidate } from '../../scripts/release/finalize-candidate.mjs';
import { finalizationFixture } from './finalization.fixtures.mjs';
import {
  stageCandidate,
  completeStageCandidate,
  stagingDiagnostic,
} from '../../scripts/release/stage-candidate.mjs';

// Real P3 composed verifier, synthetic Git history/gh results/API only.
export async function stagingFixture(vi, options = {}) {
  const {
    finish = false,
    completion = finish,
    completionParent = 'r3',
    ...packageOptions
  } = options;
  const f = finalizationFixture(packageOptions);
  vi.stubGlobal('fetch', f.fetch);
  vi.stubEnv('PATH', f.bin + ':' + process.env.PATH);
  vi.spyOn(Date, 'now').mockReturnValue(f.now);
  const finalized = await finalizeCandidate(f.input, {});
  const pairPath = join(f.input.output, 'finalized-pair.json'),
    pair = JSON.parse(readFileSync(pairPath));
  const q = f.qualificationFiles(readFileSync(pairPath), { executionKind: 'original-candidate' });
  let control = f.qualifier;
  if (completion) {
    const r3 = '4a7656cb0f402d3ea536bc8f00e5f8e3faab8b8e';
    const q = 'f8f9d78e7cb3ec3b9ac8e452a245197d18fca248';
    const internal3 = '48ec1a181d4e59791f7be460da1034914bdece82';
    const [controller, workflow] = {
      r3: [r3, r3],
      q: [q, q],
      internal3: [internal3, internal3],
      'mixed-source': [q, r3],
      'mixed-workflow': [r3, q],
      'mixed-internal3-workflow': [r3, internal3],
    }[completionParent];
    for (const [path, revision] of [
      ['scripts/release/stage-candidate.mjs', controller],
      ['.github/workflows/release.yml', workflow],
    ])
      f.write(
        path,
        execFileSync('git', ['show', revision + ':' + path], {
          cwd: fileURLToPath(new URL('../../', import.meta.url)),
        }),
      );
    control = f.commit('Synthetic failed parent with exact reviewed historical controller');
    f.main.object.sha = control;
  }
  const request = {
    formatVersion: 1,
    kind: 'r7-stage-request',
    pair,
    pairSha256: finalized.pairSha256,
    finalization: f.request,
    qualifierCommit: f.qualifier,
    qualificationId: f.qualification.artifactId,
    qualificationSha256: q.archiveSha256,
    receiptSha256: q.receiptSha256,
    approvalId: 'synthetic-approval',
    validUntil: new Date(f.now + 3600000).toISOString(),
    controlCommit: control,
    environmentId: '701',
    protectionEvidenceSha256: sha256('synthetic maintainer preflight'),
  };
  const temp = join(f.root, 'runner');
  mkdirSync(temp);
  const env = {
    GITHUB_EVENT_NAME: 'workflow_dispatch',
    GITHUB_REPOSITORY: REPOSITORY,
    GITHUB_REPOSITORY_ID: REPOSITORY_ID,
    GITHUB_REF: 'refs/heads/main',
    GITHUB_WORKFLOW_REF: REPOSITORY + '/' + WORKFLOW + '@refs/heads/main',
    GITHUB_WORKFLOW_SHA: control,
    GITHUB_SHA: control,
    GITHUB_RUN_ID: '501',
    GITHUB_RUN_ATTEMPT: '1',
    RUNNER_ENVIRONMENT: 'github-hosted',
    RUNNER_OS: 'Linux',
    RUNNER_ARCH: 'X64',
    RUNNER_TEMP: temp,
    RELEASE_OPERATION: 'stage',
    R7_STAGING_ENABLED: 'true',
    R7_STAGING_ENVIRONMENT: 'r7-staging',
    R7_STAGING_TOKEN: 'WRITE_SECRET_CANARY',
    GITHUB_TOKEN: 'READ_ONLY_CANARY',
    R7_STAGE_REQUEST_SHA256: sha256(canonicalJson(request)),
  };
  const input = {
    ...f.input,
    pairPath,
    qualificationArchivePath: q.archivePath,
    stageRequestBytes: Buffer.from(canonicalJson(request)),
    output: join(f.root, 'staged'),
  };
  const repository = { id: REPOSITORY_ID, full_name: REPOSITORY, permissions: { push: true } };
  const stageRun = {
    ...f.qRun,
    id: '501',
    path: WORKFLOW,
    head_sha: control,
    status: 'in_progress',
    conclusion: null,
  };
  const state = {
    releases: [],
    assets: new Map(),
    intents: [],
    intentBytes: new Map(),
    writes: [],
    reads: [],
    faultAt: -1,
    fault: 'lost',
    visibility: true,
    hiddenReleaseReads: 0,
    hiddenIntentReads: 0,
    postReadHook: null,
    fenceUploadFail: false,
    consumer: null,
    payloadTag: null,
    environment: { id: '701', name: 'r7-staging' },
    stageRun,
    uploadRun: stageRun,
    downloads: [],
    repository,
  };
  const base = `https://api.github.com/repos/${REPOSITORY}`;
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status });
  async function fetch(url, options) {
    const u = new URL(url),
      path = u.pathname.slice(`/repos/${REPOSITORY}`.length),
      auth = options.headers.Authorization;
    const method = options.method ?? 'GET';
    if (method === 'POST') {
      if (auth !== 'Bearer WRITE_SECRET_CANARY') throw new Error('wrong_write_credential');
      const index = state.writes.length;
      state.writes.push({ path, method });
      if (state.faultAt === index && state.fault === 'absent')
        throw new Error('lost_before_commit');
      let result;
      if (path === '/releases') {
        const r = JSON.parse(options.body);
        result = { ...r, id: '801', published_at: null };
        state.releases.push(result);
      } else {
        if (u.hostname !== 'uploads.github.com' || !/^\/releases\/801\/assets$/.test(path))
          throw new Error('wrong_upload_endpoint');
        const bytes = Buffer.from(options.body),
          name = u.searchParams.get('name'),
          id = String(900 + state.assets.size);
        result = {
          id,
          name,
          state: 'uploaded',
          content_type: 'application/octet-stream',
          size: bytes.length,
          digest: 'sha256:' + sha256(bytes),
          url: base + '/releases/assets/' + id,
        };
        state.assets.set(id, { ...result, bytes });
      }
      if (state.faultAt === index) {
        if (state.fault === 'starter' && path !== '/releases') {
          const a = state.assets.get(result.id);
          a.state = 'starter';
          a.size = 0;
        }
        if (state.fault === 'wrong-response-id') return json({ ...result, id: '1999' }, 201);
        if (state.fault === 'malformed') return new Response('not-json', { status: 201 });
        throw new Error('lost_after_commit');
      }
      return json(result, 201);
    }
    state.reads.push({ path, auth });
    if (path === '/' || path === '') return json(repository);
    if (path === '/environments/r7-staging')
      return json(state.environment, state.environment ? 200 : 404);
    if (path === '/git/ref/tags/' + input.releaseVersion)
      return state.consumer ? json(state.consumer) : json({}, 404);
    if (path === '/git/ref/tags/payload-' + input.releaseVersion)
      return state.payloadTag ? json(state.payloadTag) : json({}, 404);
    if (path === '/actions/runs/501/attempts/1') return json(state.stageRun);
    if (path === '/actions/runs/503/attempts/1') return json(state.completionRun);
    if (path === '/actions/runs/503/approvals') return json(state.approvals);
    if (path === '/actions/runs/505/approvals') return json(state.finishApprovals);
    if (path === '/actions/runs/505/attempts/1') return json(state.finishRun);
    if (path === '/actions/runs/505/attempts/1/jobs')
      return json({ total_count: 1, jobs: [state.finishJob] });
    if (path === '/actions/jobs/551') return json(state.parentJob);
    if (path === '/actions/jobs/553') return json(state.completionJob);
    if (path === '/actions/runs/501/attempts/1/jobs')
      return json({ total_count: 1, jobs: [state.parentJob] });
    if (path === '/actions/runs/503/attempts/1/jobs')
      return json({ total_count: 1, jobs: [state.completionJob] });
    if (path === '/actions/artifacts' && u.searchParams.has('name')) {
      const artifacts = state.intents.filter((a) => a.name === u.searchParams.get('name'));
      if (artifacts.length && state.hiddenIntentReads > 0) {
        state.hiddenIntentReads--;
        return json({ total_count: 0, artifacts: [] });
      }
      return json({ total_count: artifacts.length, artifacts });
    }
    if (path.startsWith('/releases')) {
      if (auth !== 'Bearer WRITE_SECRET_CANARY') throw new Error('draft_read_wrong_credential');
      if (state.postReadHook) state.postReadHook(state);
      if (path === '/releases') {
        if (state.releases.length > 0 && state.hiddenReleaseReads > 0) {
          state.hiddenReleaseReads--;
          return json([]);
        }
        return json(state.visibility ? state.releases : []);
      }
      if (path === '/releases/801')
        return state.releases.length ? json(state.releases[0]) : json({}, 404);
      if (path === '/releases/801/assets')
        return json([...state.assets.values()].map(({ bytes, ...a }) => a));
      if (path.startsWith('/releases/assets/')) {
        const a = state.assets.get(path.split('/').at(-1));
        return a ? new Response(a.bytes) : json({}, 404);
      }
      throw new Error('unknown_release_endpoint');
    }
    // P3's fixture requires redirect:error; stage's fixed REST adapter uses
    // manual redirects so it can separately admit binary 302 responses.
    return f.fetch(url, { ...options, redirect: 'error' });
  }
  vi.stubGlobal('fetch', fetch);
  const transport = {
    async upload(name, bytes) {
      state.writes.push({ method: 'INTENT', path: name });
      const a = {
        id: String(601 + state.intents.length),
        name,
        expired: false,
        digest: 'sha256:' + sha256(bytes),
        size_in_bytes: bytes.length,
        created_at: new Date(f.now - 1000).toISOString(),
        expires_at: new Date(f.now + 86400000).toISOString(),
        workflow_run: {
          id: String(state.uploadRun.id),
          repository_id: REPOSITORY_ID,
          head_repository_id: REPOSITORY_ID,
          head_branch: 'main',
          head_sha: state.uploadRun.head_sha,
        },
      };
      state.intents.push(a);
      state.intentBytes.set(a.id, Buffer.from(bytes));
      if (state.fenceUploadFail) throw new Error('lost_intent_response');
      return a.id;
    },
    async download(a) {
      state.downloads.push(String(a.id));
      return { bytes: state.intentBytes.get(a.id) };
    },
  };
  function again() {
    return { ...input, output: join(f.root, 'staged-' + crypto.randomUUID()) };
  }
  function approved(r = request) {
    input.stageRequestBytes = Buffer.from(canonicalJson(r));
    env.R7_STAGE_REQUEST_SHA256 = sha256(input.stageRequestBytes);
  }
  const result = { f, env, input, request, q, state, transport, again, approved };
  if (completion) {
    state.faultAt = 1;
    state.fault = 'wrong-response-id';
    const progress = { checkpoint: 'unknown' };
    const failure = await stageCandidate(input, { ...env }, { transport }, progress).catch(
      (e) => e,
    );
    const diagnostic = stagingDiagnostic(failure)
      .trim()
      .replace('checkpoint=unknown', 'checkpoint=' + progress.checkpoint);
    if (
      diagnostic !==
      'candidate_staging_denied checkpoint=release_readback code=stage_create_unknown'
    )
      throw new Error('synthetic_parent_failure_drift: ' + diagnostic);
    const rawLog = Buffer.from('\u001b[32mSYNTHETIC GitHub job log\u001b[0m\n' + diagnostic + '\n');
    const parentLogPath = join(f.root, 'parent-job.log');
    writeFileSync(parentLogPath, rawLog);
    const gh = join(f.bin, 'gh');
    writeFileSync(
      gh,
      readFileSync(gh, 'utf8').replace(
        "if(args[0]==='--version')",
        `if(args[0]==='api' && args.includes('/repos/${REPOSITORY}/actions/jobs/551/logs')){if(!args.includes('--allow-escape-sequences'))process.exit(1);process.stdout.write(fs.readFileSync(${JSON.stringify(parentLogPath)}));}else if(args[0]==='--version')`,
      ),
    );
    Object.assign(stageRun, { status: 'completed', conclusion: 'failure' });
    state.parentJob = {
      id: '551',
      run_id: '501',
      run_attempt: 1,
      head_sha: control,
      name: 'stage',
      status: 'completed',
      conclusion: 'failure',
    };
    if (finish)
      for (const path of ['scripts/release/stage-candidate.mjs', '.github/workflows/release.yml'])
        f.write(
          path,
          execFileSync('git', ['show', '8acaf6e97b00967555958555db17ed8d479dd5b2:' + path], {
            cwd: fileURLToPath(new URL('../../', import.meta.url)),
          }),
        );
    f.write('completion-control.txt', 'Synthetic independently reviewed completion controller\n');
    const completionControl = f.commit('Synthetic completion controller distinct from parent');
    f.main.object.sha = completionControl;
    state.completionRun = {
      ...stageRun,
      id: '503',
      head_sha: completionControl,
      status: 'in_progress',
      conclusion: null,
    };
    state.completionJob = {
      id: '553',
      run_id: '503',
      run_attempt: 1,
      head_sha: completionControl,
      name: 'stage',
      status: 'in_progress',
      conclusion: null,
    };
    state.uploadRun = state.completionRun;
    const completionRequest = {
      formatVersion: 1,
      kind: 'r7-stage-completion-request',
      stageRequest: request,
      stageRequestSha256: sha256(canonicalJson(request)),
      origin: {
        runId: '501',
        runAttempt: '1',
        controlCommit: control,
        stageJobId: '551',
        jobLogSha256: sha256(rawLog),
        intentId: '601',
        intentSha256: sha256(state.intentBytes.get('601')),
        diagnostic,
      },
      releaseId: '801',
      descriptorSha256: sha256(state.releases[0].body),
      controlCommit: completionControl,
      environmentId: request.environmentId,
      protectionEvidenceSha256: request.protectionEvidenceSha256,
      approvalId: request.approvalId,
      validUntil: request.validUntil,
      ownerPolicy: 'root-normal-review-run-attempt1',
    };
    Object.assign(env, {
      RELEASE_OPERATION: 'complete-stage',
      GITHUB_WORKFLOW_SHA: completionControl,
      GITHUB_SHA: completionControl,
      GITHUB_RUN_ID: '503',
    });
    input.output = join(f.root, 'completion');
    state.approvals = [
      {
        state: 'approved',
        user: { id: 16307884 },
        environments: [{ id: request.environmentId, name: 'r7-staging' }],
        comment: '',
      },
    ];
    function completionApproved() {
      input.completionRequestBytes = Buffer.from(canonicalJson(completionRequest));
      env.R7_STAGE_COMPLETION_REQUEST_SHA256 = sha256(input.completionRequestBytes);
      state.approvals[0].comment = canonicalJson({
        formatVersion: 1,
        kind: 'r7-stage-completion-owner',
        runId: '503',
        runAttempt: '1',
        requestSha256: env.R7_STAGE_COMPLETION_REQUEST_SHA256,
        parentIntentId: '601',
        releaseId: '801',
      });
    }
    completionApproved();
    state.originWrites = state.writes;
    state.writes = [];
    state.downloads = [];
    state.faultAt = -1;
    state.fault = 'lost';
    Object.assign(result, { completionRequest, completionApproved, parentLogPath });
    if (finish) {
      const priorFetch = fetch;
      vi.stubGlobal('fetch', async (url, opts) => {
        if (
          state.assets.size === 13 &&
          new URL(url).pathname.endsWith('/git/ref/tags/' + input.releaseVersion)
        )
          throw new Error('SYNTHETIC unknown before ZIP');
        return priorFetch(url, opts);
      });
      const progress = { checkpoint: 'unknown' };
      const failed = await completeStageCandidate(input, { ...env }, { transport }, progress).catch(
        (e) => e,
      );
      if (
        state.assets.size !== 13 ||
        progress.checkpoint !== 'prewrite' ||
        !(failed instanceof Error)
      )
        throw new Error('synthetic_failed_completion_drift');
      vi.stubGlobal('fetch', fetch);
      const diagnostic = 'candidate_staging_denied checkpoint=prewrite code=unknown';
      const raw = Buffer.from('\u001b[32mSYNTHETIC X log\u001b[0m\n' + diagnostic + '\n');
      const completionLogPath = join(f.root, 'completion-job.log');
      writeFileSync(completionLogPath, raw);
      writeFileSync(
        gh,
        readFileSync(gh, 'utf8').replace(
          "if(args[0]==='api' && args.includes('/repos/",
          `if(args[0]==='api' && args.includes('/repos/${REPOSITORY}/actions/jobs/553/logs')){if(!args.includes('--allow-escape-sequences'))process.exit(1);process.stdout.write(fs.readFileSync(${JSON.stringify(completionLogPath)}));}else if(args[0]==='api' && args.includes('/repos/`,
        ),
      );
      Object.assign(state.completionRun, { status: 'completed', conclusion: 'failure' });
      Object.assign(state.completionJob, { status: 'completed', conclusion: 'failure' });
      f.write('finish-control.txt', 'Synthetic final ZIP controller\n');
      const finishControl = f.commit('Synthetic final ZIP controller');
      f.main.object.sha = finishControl;
      state.finishRun = {
        ...state.completionRun,
        id: '505',
        head_sha: finishControl,
        created_at: new Date(f.now - 1000).toISOString(),
        status: 'in_progress',
        conclusion: null,
      };
      state.finishJob = {
        ...state.completionJob,
        id: '555',
        run_id: '505',
        head_sha: finishControl,
        created_at: new Date(f.now - 1000).toISOString(),
        status: 'in_progress',
        conclusion: null,
      };
      state.uploadRun = state.finishRun;
      const finishRequest = {
        formatVersion: 1,
        kind: 'r7-stage-finish-request',
        previousRequest: completionRequest,
        previousRequestSha256: sha256(input.completionRequestBytes),
        origin: {
          runId: '503',
          runAttempt: '1',
          controlCommit: completionControl,
          stageJobId: '553',
          jobLogSha256: sha256(raw),
          intentId: '602',
          intentSha256: sha256(state.intentBytes.get('602')),
          diagnostic,
          oldWireAttempt: 'UNKNOWN',
        },
        snapshot: [...state.assets.values()]
          .map(({ name, id, size, digest }) => ({ name, id, size, sha256: digest.slice(7) }))
          .sort((a, b) => (a.name < b.name ? -1 : 1)),
        releaseId: '801',
        descriptorSha256: completionRequest.descriptorSha256,
        controlCommit: finishControl,
        environmentId: request.environmentId,
        protectionEvidenceSha256: request.protectionEvidenceSha256,
        approvalId: request.approvalId,
        validUntil: request.validUntil,
        ownerPolicy: 'root-normal-review-run-attempt1',
      };
      state.finishApprovals = [{ ...state.approvals[0], comment: '' }];
      function finishApproved() {
        input.finishRequestBytes = Buffer.from(canonicalJson(finishRequest));
        env.R7_STAGE_FINISH_REQUEST_SHA256 = sha256(input.finishRequestBytes);
        state.finishApprovals[0].comment = canonicalJson({
          formatVersion: 1,
          kind: 'r7-stage-finish-owner',
          runId: '505',
          runAttempt: '1',
          requestSha256: env.R7_STAGE_FINISH_REQUEST_SHA256,
          parentIntentId: '601',
          completionIntentId: '602',
          releaseId: '801',
          snapshotSha256: sha256(canonicalJson(finishRequest.snapshot)),
        });
      }
      Object.assign(env, {
        RELEASE_OPERATION: 'finish-stage',
        GITHUB_RUN_ID: '505',
        GITHUB_WORKFLOW_SHA: finishControl,
        GITHUB_SHA: finishControl,
      });
      input.output = join(f.root, 'finish');
      finishApproved();
      state.completionWrites = state.writes;
      state.writes = [];
      state.downloads = [];
      state.faultAt = -1;
      Object.assign(result, { finishRequest, finishApproved, completionLogPath });
    }
  }
  return result;
}
