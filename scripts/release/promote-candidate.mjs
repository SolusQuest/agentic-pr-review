import { execFile } from 'node:child_process';
import { appendFile, lstat, mkdir } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { canonicalJson, sha256, validateReleaseVersion } from './build-payload.format.mjs';
import { admitOutput } from './build-payload.mjs';
import { decimal, REPOSITORY, REPOSITORY_ID, requireThat, timestamp } from './candidate.mjs';
import { verifyQualifiedPair } from './finalize-candidate.mjs';
import { admitWorkflow } from './prepare-candidate.mjs';
import {
  acquire,
  artifactTransport,
  durableFile,
  intentMetadata,
  releaseState,
  verifyAssets,
  verifyStagedEvidence,
} from './stage-candidate.mjs';
import { same } from './stage-candidate.format.mjs';
import {
  parsePromotionRequest,
  promotionIntent,
  promotionIntentName,
  publicIdentity,
  PROMOTION_LIMITS,
  PUBLICATION_ENVIRONMENT,
} from './promote-candidate.format.mjs';
import {
  promotionHttp,
  PromotionAuthenticatedReadUnavailable,
  PromotionPublicReadUnavailable,
  promotionWriteOutcome,
  verifyPublicRuntime,
} from './promote-candidate.http.mjs';
import { GH_VERSION } from './verify-provenance.mjs';

const ROOT = `/repos/${REPOSITORY}`;
const runFile = promisify(execFile);
const diagnostics = new WeakMap();
const diagnosticCodes = new Set([
  'promotion_authority_denied',
  'promotion_authority_expired',
  'promotion_environment_denied',
  'promotion_immutable_protection_denied',
  'promotion_action_protection_denied',
  'promotion_protection_drift',
  'promotion_draft_visibility_denied',
  'promotion_token_isolation_denied',
  'promotion_intent_not_visible',
  'promotion_intent_write_unknown',
  'stage_intent_producer_denied',
  'stage_intent_transport_drift',
  'sdk_read_scope_denied',
  'promotion_recovery_incomplete',
  'promotion_read_denied',
  'promotion_transport_unknown',
  'promotion_response_invalid',
  'promotion_pagination_invalid',
  'promotion_pagination_incomplete',
  'promotion_asset_record_drift',
  'promotion_public_read_unavailable',
  'promotion_public_rate_limited',
  'promotion_public_read_capacity_unavailable',
  'promotion_public_read_http_400',
  'promotion_public_read_http_401',
  'promotion_public_read_http_403',
  'promotion_public_read_http_409',
  'promotion_public_read_http_422',
  'promotion_public_read_http_5xx',
  'promotion_public_read_http_other',
  'promotion_public_bytes_drift',
  'promotion_public_asset_drift',
  'promotion_public_repository_denied',
  'promotion_redirect_denied',
  'promotion_download_denied',
  'promotion_asset_size_drift',
  'promotion_runtime_denied',
  'promotion_release_verification_denied',
  'promotion_payload_ref_missing',
  'promotion_payload_ref_drift',
  'promotion_action_ref_drift',
  'promotion_publish_response_drift',
  'promotion_tag_response_drift',
  'stage_release_missing',
  'stage_duplicate_release',
  'stage_release_id_drift',
  'stage_foreign_release',
  'stage_asset_set_drift',
  'stage_asset_drift',
  'stage_asset_id_drift',
  'stage_intent_ambiguous',
  'stage_intent_identity_denied',
  'stage_intent_transport_drift',
  'stage_intent_invalid',
  'stage_intent_drift',
  'stage_intent_producer_denied',
  'stage_artifact_transport_unknown',
  'stage_raw_inventory_invalid',
  'stage_raw_digest_invalid',
  'stage_asset_bytes_drift',
]);

async function diagnose(progress, operation) {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof Error && !diagnostics.has(error)) {
      const code = Object.getOwnPropertyDescriptor(error, 'message')?.value;
      diagnostics.set(error, {
        checkpoint: progress.checkpoint,
        outcome: progress.outcome,
        code: diagnosticCodes.has(code) ? code : 'unknown',
        readCheck:
          error instanceof PromotionAuthenticatedReadUnavailable ? progress.readCheck : null,
      });
    }
    throw error;
  }
}

export function promotionDiagnostic(error) {
  const record = diagnostics.get(error);
  const {
    checkpoint = 'unknown',
    outcome = 'not_attempted',
    code = 'unknown',
    readCheck,
  } = record ?? {};
  const detail = readCheck ? ` read_check=${readCheck}` : '';
  return `candidate_promotion_denied checkpoint=${checkpoint} outcome=${outcome} code=${code}${detail}\n`;
}

async function readNewIntent(read, uploadedId, until) {
  // Repeat only an empty census or a typed empty current-job lookup after the
  // SDK positively identified the single upload.
  let fence = await read();
  for (let retry = 0; !fence && uploadedId && retry < 5; retry++) {
    fresh(until - 1000);
    await delay(1000);
    fresh(until);
    fence = await read();
  }
  requireThat(fence || !uploadedId, 'promotion_intent_not_visible');
  return fence;
}
function capture(env) {
  const tokens = { publisher: env.R7_PUBLISH_TOKEN, protection: env.R7_PROTECTION_TOKEN };
  for (const name of ['R7_PUBLISH_TOKEN', 'R7_PROTECTION_TOKEN']) {
    delete env[name];
    delete process.env[name];
  }
  return tokens;
}
function isolate(tokens, env) {
  const values = Object.values(tokens);
  requireThat(
    typeof env.GITHUB_TOKEN === 'string' &&
      env.GITHUB_TOKEN.length > 0 &&
      values.every(
        (t) =>
          typeof t === 'string' &&
          t.length > 0 &&
          ![
            env.GITHUB_TOKEN,
            env.GH_TOKEN,
            process.env.GH_TOKEN,
            process.env.GITHUB_TOKEN,
          ].includes(t),
      ) &&
      values[0] !== values[1],
    'promotion_token_isolation_denied',
  );
}
function authority(input, env, r) {
  const producer = admitWorkflow(env, input.repo);
  requireThat(
    ['promote', 'recover-promote'].includes(env.RELEASE_OPERATION) &&
      env.R7_PUBLICATION_ENABLED === 'true' &&
      env.R7_PUBLICATION_ENVIRONMENT === PUBLICATION_ENVIRONMENT &&
      producer.workflowCommit === r.controlCommit &&
      r.stageRequest.pair.payload.identity.sourceCommit === input.sourceCommit &&
      r.stageRequest.pair.payload.identity.releaseVersion === input.releaseVersion,
    'promotion_authority_denied',
  );
  validateReleaseVersion(input.releaseVersion);
  return producer;
}
function fresh(until) {
  requireThat(Date.now() < until, 'promotion_authority_expired');
}
export async function preflightPublication(r, get) {
  const e = await get(`${ROOT}/environments/${PUBLICATION_ENVIRONMENT}`);
  requireThat(
    e?.name === PUBLICATION_ENVIRONMENT && decimal(e.id) === r.environmentId,
    'promotion_environment_denied',
  );
}
export async function readProtection(r, http) {
  const immutable = await http.get(ROOT + '/immutable-releases');
  requireThat(immutable?.enabled === true, 'promotion_immutable_protection_denied');
  const s = await http.get(`${ROOT}/rulesets/${r.actionRulesetId}`),
    ref = 'refs/tags/' + r.stageRequest.pair.payload.identity.releaseVersion;
  const names = s?.conditions?.ref_name;
  requireThat(
    s &&
      decimal(s.id) === r.actionRulesetId &&
      s.source_type === 'Repository' &&
      s.source === REPOSITORY &&
      s.target === 'tag' &&
      s.enforcement === 'active' &&
      Array.isArray(s.bypass_actors) &&
      s.bypass_actors.length === 0 &&
      s.conditions &&
      Object.keys(s.conditions).length === 1 &&
      names &&
      Object.keys(names).sort().join(',') === 'exclude,include' &&
      Array.isArray(names.exclude) &&
      names.exclude.length === 0 &&
      Array.isArray(names.include) &&
      names.include.length === 1 &&
      [ref, 'refs/tags/v*-internal.*'].includes(names.include[0]) &&
      Array.isArray(s.rules) &&
      s.rules.length === 2,
    'promotion_action_protection_denied',
  );
  const update = s.rules.find((x) => x.type === 'update'),
    deletion = s.rules.find((x) => x.type === 'deletion');
  requireThat(
    update &&
      deletion &&
      same(deletion, { type: 'deletion' }) &&
      (same(update, { type: 'update' }) ||
        same(update, { type: 'update', parameters: { update_allows_fetch_and_merge: false } })),
    'promotion_action_protection_denied',
  );
  return {
    immutableEnabled: true,
    enforcedByOwner: immutable.enforced_by_owner === true,
    actionRuleset: {
      id: r.actionRulesetId,
      source: s.source,
      target: s.target,
      enforcement: s.enforcement,
      conditions: s.conditions,
      rules: s.rules,
      bypass_actors: [],
    },
  };
}
async function refs(http, r, publicPayload, complete) {
  const p = r.stageRequest.pair,
    version = p.payload.identity.releaseVersion;
  const c = await http.get(`${ROOT}/git/ref/tags/${version}`, true);
  requireThat(
    complete
      ? c?.ref === 'refs/tags/' + version &&
          c.object?.type === 'commit' &&
          c.object.sha === p.action.commit
      : c === null,
    'promotion_action_ref_drift',
  );
  const payload = await http.get(`${ROOT}/git/ref/tags/payload-${version}`, true);
  requireThat(payload || !publicPayload, 'promotion_payload_ref_missing');
  if (payload) {
    requireThat(payload.ref === `refs/tags/payload-${version}`, 'promotion_payload_ref_drift');
    let object = payload.object;
    const visited = new Set();
    for (let n = 0; object?.type === 'tag' && n < 5; n++) {
      requireThat(
        /^[a-f0-9]{40}$/.test(object.sha) && !visited.has(object.sha),
        'promotion_payload_ref_drift',
      );
      visited.add(object.sha);
      object = (await http.get(`${ROOT}/git/tags/${object.sha}`))?.object;
    }
    requireThat(
      object?.type === 'commit' && object.sha === p.payload.identity.sourceCommit,
      'promotion_payload_ref_drift',
    );
  }
}
async function nativeReleaseProof(tag, archivePath, scratch, env) {
  const config = join(scratch, 'gh-config');
  await mkdir(config, { mode: 0o700 });
  const childEnv = {
    PATH: process.env.PATH,
    HOME: config,
    GH_CONFIG_DIR: config,
    XDG_CACHE_HOME: config,
    GH_HOST: 'github.com',
    GH_TOKEN: env.GITHUB_TOKEN,
    GH_PROMPT_DISABLED: '1',
    GH_NO_UPDATE_NOTIFIER: '1',
  };
  async function gh(args) {
    try {
      return await runFile('gh', args, {
        env: childEnv,
        timeout: 120000,
        killSignal: 'SIGKILL',
        maxBuffer: 1048576,
      });
    } catch {
      throw new Error('promotion_release_verification_denied');
    }
  }
  requireThat(
    (await gh(['--version'])).stdout.split('\n')[0].startsWith(`gh version ${GH_VERSION} (`),
    'promotion_release_verifier_version_denied',
  );
  await gh(['release', 'verify', tag, '--repo', REPOSITORY]);
  await gh(['release', 'verify-asset', tag, archivePath, '--repo', REPOSITORY]);
}
const PUBLIC_READ_RETRIES = 5;

async function verifyPublicRepository(read) {
  const repository = await read();
  requireThat(
    repository?.full_name === REPOSITORY &&
      decimal(repository.id) === REPOSITORY_ID &&
      repository.private === false &&
      repository.visibility === 'public',
    'promotion_public_repository_denied',
  );
}

function readObserver(until, retryUntil, retryLimit, retryDelay, wait) {
  let retries = 0;
  return async (read) => {
    for (;;) {
      fresh(until);
      try {
        const result = await read();
        fresh(until);
        return result;
      } catch (error) {
        const pause = retryDelay(error, retries);
        if (pause === null || retries >= retryLimit || Date.now() + pause >= retryUntil)
          throw error;
        retries += 1;
        await wait(pause);
        fresh(until);
        if (Date.now() >= retryUntil) throw error;
      }
    }
  };
}

function publicReadDelay(error, retries, allowMissingRelease) {
  const backoff = 1_000 * 2 ** retries;
  if (error instanceof PromotionPublicReadUnavailable)
    return Math.max(backoff, error.minimumDelayMs);
  return allowMissingRelease && error?.message === 'stage_release_missing' ? backoff : null;
}

async function publicProof(input, r, evidence, publicHttp, output, env, until, progress, wait) {
  // A short shared budget applies only to public visibility reads.
  const observe = readObserver(
    until,
    Math.min(until, Date.now() + 60_000),
    PUBLIC_READ_RETRIES,
    (error, retries) => publicReadDelay(error, retries, true),
    wait,
  );
  progress.checkpoint = 'public_release_readback';
  await verifyPublicRepository(() => observe(() => publicHttp.get(ROOT)));
  const state = await observe(() =>
    releaseState(publicHttp, evidence.descriptor, evidence.state.id, 'public'),
  );
  const directory = join(output, 'public');
  await mkdir(directory, { mode: 0o700 });
  // This cache is populated ONLY by independently downloaded unauthenticated bytes.
  const cache = new Map(),
    paths = {};
  progress.checkpoint = 'public_asset_download';
  for (const a of r.stagedRecord.assets) {
    const bytes = await observe(() => publicHttp.assetBytes(a.id, a.size));
    requireThat(sha256(bytes) === a.sha256, 'promotion_public_bytes_drift');
    const path = join(directory, a.name);
    await durableFile(path, bytes);
    paths[a.name] = path;
    cache.set(a.name, a);
  }
  requireThat(
    same(await verifyAssets(publicHttp, state, evidence.assets, cache), r.stagedRecord.assets),
    'promotion_public_asset_drift',
  );
  const original = r.stageRequest,
    pair = original.pair;
  progress.checkpoint = 'public_qualification';
  await verifyQualifiedPair(
    {
      ...input,
      requestBytes: Buffer.from(canonicalJson(original.finalization)),
      archivePath: paths[pair.payload.archiveName],
      candidatePath: paths['candidate.json'],
      mapPath: paths['action-payload-map.json'],
      bundlePath: paths['provenance-bundle.json'],
      pairPath: paths['finalized-pair.json'],
      pairSha256: original.pairSha256,
      qualifierCommit: original.qualifierCommit,
      qualificationId: original.qualificationId,
      qualificationSha256: original.qualificationSha256,
      receiptSha256: original.receiptSha256,
      qualificationArchivePath: paths['qualification.zip'],
    },
    env,
  );
  fresh(until);
  progress.checkpoint = 'public_runtime';
  await verifyPublicRuntime(pair.action.runtime.policy);
  fresh(until);
  progress.checkpoint = 'public_release_integrity';
  await nativeReleaseProof(evidence.descriptor.tag, paths[pair.payload.archiveName], output, env);
  // Re-enumerate identities after the independent gate; replacement IDs cannot be hidden by a cache.
  progress.checkpoint = 'public_final_readback';
  const after = await observe(() =>
    releaseState(publicHttp, evidence.descriptor, state.id, 'public'),
  );
  requireThat(
    same(await verifyAssets(publicHttp, after, evidence.assets, cache), r.stagedRecord.assets),
    'promotion_public_asset_drift',
  );
  return {
    ...publicIdentity(r),
    bytesVerified: true,
    qualificationVerified: true,
    releaseIntegrityVerified: true,
    runtimePolicy: pair.action.runtime.policy,
  };
}
export function promoteCandidate(input, env = process.env, adapters = {}) {
  const progress = { checkpoint: 'authority', outcome: 'not_attempted' };
  return diagnose(progress, () => performPromotion(input, env, adapters, progress));
}

async function performPromotion(input, env, adapters, progress) {
  const tokens = capture(env);
  const r = parsePromotionRequest(input.promotionRequestBytes, env.R7_PUBLISH_REQUEST_SHA256),
    producer = authority(input, env, r);
  isolate(tokens, env);
  fresh(timestamp(r.validUntil));
  const http = adapters.http ?? promotionHttp(tokens.publisher, 'publisher'),
    protectionHttp = adapters.protectionHttp ?? promotionHttp(tokens.protection, 'protection'),
    publicHttp = adapters.publicHttp ?? promotionHttp(null, 'public');
  progress.checkpoint = 'publisher_access';
  const repository = await http.get(ROOT);
  requireThat(
    repository?.full_name === REPOSITORY &&
      decimal(repository.id) === REPOSITORY_ID &&
      repository.permissions?.push === true &&
      repository.private === false &&
      repository.visibility === 'public',
    'promotion_draft_visibility_denied',
  );
  await preflightPublication(r, http.get);
  progress.checkpoint = 'protection';
  const protection = await readProtection(r, protectionHttp);
  const output = admitOutput(input.repo, input.output);
  await mkdir(output, { mode: 0o700 });
  const transport = adapters.transport ?? artifactTransport(output, env);
  progress.checkpoint = 'staged_evidence';
  const original = r.stageRequest,
    pair = original.pair,
    initial = await http.get(`${ROOT}/releases/${r.stagedRecord.releaseId}`),
    phase = initial.draft === true ? 'draft' : 'public';
  const evidence = await verifyStagedEvidence(
    {
      ...input,
      stageRequestBytes: Buffer.from(canonicalJson(original)),
      stageRequestSha256: r.stageRequestSha256,
      expectedRecordBytes: Buffer.from(canonicalJson(r.stagedRecord)),
      expectedRecordSha256: r.stagedRecordSha256,
    },
    env,
    http,
    transport,
    phase,
  );
  let until = Math.min(timestamp(r.validUntil), evidence.until);
  fresh(until);
  const name = promotionIntentName(r),
    expected = promotionIntent(r, sha256(input.promotionRequestBytes), producer);
  const readIntent = (acknowledgedId = null) =>
    intentMetadata(http, name, r, expected, transport, until, false, acknowledgedId);
  progress.checkpoint = 'prior_intent';
  let fence = await readIntent();
  async function check(publicPayload, complete) {
    // The current owner can reread a check after a pre-response GET failure.
    // A single shared allowance covers all authenticated checks at this checkpoint.
    const observe = readObserver(
      until,
      until,
      2,
      (error, retries) =>
        error instanceof PromotionAuthenticatedReadUnavailable ? 1_000 * 2 ** retries : null,
      adapters.waitForAuthenticatedRead ?? delay,
    );
    progress.readCheck = 'protection';
    requireThat(
      same(await observe(() => readProtection(r, protectionHttp)), protection),
      'promotion_protection_drift',
    );
    progress.readCheck = 'refs';
    await observe(() => refs(http, r, publicPayload, complete));
    progress.readCheck = 'release';
    const state = await observe(() =>
      releaseState(
        http,
        evidence.descriptor,
        evidence.state.id,
        publicPayload ? 'public' : 'draft',
      ),
    );
    progress.readCheck = 'assets';
    requireThat(
      same(
        await observe(() => verifyAssets(http, state, evidence.assets, new Map())),
        r.stagedRecord.assets,
      ),
      'promotion_asset_record_drift',
    );
    progress.readCheck = null;
    return state;
  }
  if (fence) {
    // Every subsequent process is READ ONLY, including same run/attempt and new nonces.
    until = Math.min(until, timestamp(fence.expiresAt));
    requireThat(phase === 'public', 'promotion_recovery_incomplete');
    progress.checkpoint = 'recovery_readback';
    await check(true, true);
  } else {
    requireThat(
      env.RELEASE_OPERATION === 'promote' && phase === 'draft',
      'promotion_intent_missing',
    );
    progress.checkpoint = 'pre_intent_checks';
    await check(false, false);
    requireThat(
      env.RUNNER_TEMP && (await lstat(env.RUNNER_TEMP)).isDirectory(),
      'promotion_claim_denied',
    );
    progress.checkpoint = 'public_capacity_preflight';
    const observePreflight = readObserver(
      until,
      Math.min(until, Date.now() + 180_000),
      2,
      (error, retries) => publicReadDelay(error, retries, false),
      adapters.waitForPublicRead ?? delay,
    );
    await verifyPublicRepository(() => observePreflight(() => publicHttp.get(ROOT)));
    const publishedReleases = await observePreflight(() => publicHttp.list(ROOT + '/releases'));
    // Reserve complete release-state reads, including the new release and the
    // cost of restarting an interrupted read. The asset census fits in one page.
    const releasePages = Math.floor((publishedReleases.length + 1) / 100) + 1;
    const releaseStateReads = releasePages + 2;
    const requiredReads =
      1 + (2 + PUBLIC_READ_RETRIES) * releaseStateReads + r.stagedRecord.assets.length;
    requireThat(
      publicHttp.publicReadsRemaining() >= requiredReads,
      'promotion_public_read_capacity_unavailable',
    );
    fresh(until);
    progress.checkpoint = 'intent_claim';
    const bytes = Buffer.from(canonicalJson(expected));
    await durableFile(join(env.RUNNER_TEMP, name + '.claim'), bytes);
    let uploadedId = null;
    progress.checkpoint = 'intent_upload';
    progress.outcome = 'upload_unconfirmed';
    try {
      uploadedId = await transport.upload(
        name,
        bytes,
        Math.max(1, Math.ceil((until - Date.now()) / 86400000) + 1),
      );
    } catch {
      /* Unknown persistence never authorizes a write. */
    }
    if (uploadedId) progress.outcome = 'upload_acknowledged';
    progress.checkpoint = 'intent_readback';
    fence = await readNewIntent(() => readIntent(uploadedId), uploadedId, until);
    requireThat(
      uploadedId &&
        fence?.artifactId === uploadedId &&
        same(fence.producer, producer) &&
        fence.sha256 === sha256(bytes),
      'promotion_intent_write_unknown',
    );
    until = Math.min(until, timestamp(fence.expiresAt));
    progress.checkpoint = 'pre_publish_checks';
    progress.outcome = 'not_attempted';
    await check(false, false);
    let response = null;
    progress.checkpoint = 'publish_request';
    try {
      response = await http.patch(`${ROOT}/releases/${evidence.state.id}`, {
        draft: false,
        prerelease: true,
        make_latest: 'false',
      });
      progress.outcome = 'response_confirmed';
    } catch (error) {
      progress.outcome = promotionWriteOutcome(error);
      /* One PATCH. Exact readback is the only permitted reconciliation. */
    }
    progress.checkpoint = 'publish_readback';
    const state = await check(true, false);
    requireThat(
      !response ||
        (decimal(response.id) === state.id &&
          response.draft === false &&
          response.prerelease === true &&
          response.immutable === true &&
          response.tag_name === evidence.descriptor.tag &&
          response.target_commitish === pair.payload.identity.sourceCommit &&
          response.body === canonicalJson(evidence.descriptor)),
      'promotion_publish_response_drift',
    );
  }
  progress.outcome = 'not_attempted';
  const proof = await publicProof(
    input,
    r,
    evidence,
    publicHttp,
    output,
    env,
    until,
    progress,
    adapters.waitForPublicRead ?? delay,
  );
  if (phase === 'draft') {
    progress.checkpoint = 'pre_tag_checks';
    await check(true, false);
    let response = null;
    progress.checkpoint = 'tag_request';
    try {
      response = await http.post(ROOT + '/git/refs', {
        ref: 'refs/tags/' + input.releaseVersion,
        sha: pair.action.commit,
      });
      progress.outcome = 'response_confirmed';
    } catch (error) {
      progress.outcome = promotionWriteOutcome(error);
      /* One POST. An absent/unknown ref is not authority to replay. */
    }
    progress.checkpoint = 'tag_readback';
    await check(true, true);
    requireThat(
      !response ||
        (response.ref === 'refs/tags/' + input.releaseVersion &&
          response.object?.type === 'commit' &&
          response.object.sha === pair.action.commit),
      'promotion_tag_response_drift',
    );
  }
  progress.checkpoint = 'final_readback';
  await check(true, true);
  progress.checkpoint = 'record_write';
  const result = {
    formatVersion: 1,
    kind: 'r7-published-pair',
    requestSha256: sha256(input.promotionRequestBytes),
    stagedRecordSha256: r.stagedRecordSha256,
    pairSha256: original.pairSha256,
    qualificationSha256: original.qualificationSha256,
    receiptSha256: original.receiptSha256,
    provenanceSha256: pair.provenance.bundleSha256,
    sourceCommit: pair.payload.identity.sourceCommit,
    workflowCommit: pair.producer.workflowCommit,
    actionCommit: pair.action.commit,
    qualifierCommit: original.qualifierCommit,
    releaseVersion: input.releaseVersion,
    releaseId: evidence.state.id,
    assets: r.stagedRecord.assets,
    protection,
    intent: fence,
    publicProof: proof,
  };
  const bytes = Buffer.from(canonicalJson(result)),
    hash = sha256(bytes);
  requireThat(bytes.length <= PROMOTION_LIMITS.record, 'promotion_record_limit');
  await durableFile(join(output, 'published-pair.json'), bytes);
  await durableFile(join(output, 'published-pair.sha256'), Buffer.from(hash + '\n'));
  if (env.GITHUB_OUTPUT)
    await appendFile(
      env.GITHUB_OUTPUT,
      `published_sha256=${hash}\nrelease_id=${evidence.state.id}\npublished_json=${bytes.toString('utf8')}\n`,
    );
  if (env.GITHUB_STEP_SUMMARY)
    await appendFile(
      env.GITHUB_STEP_SUMMARY,
      `Published pair ${input.releaseVersion}\nRecord SHA256: ${hash}\nAction: ${pair.action.commit}\nPayload source: ${pair.payload.identity.sourceCommit}\n`,
    );
  return { publishedSha256: hash, releaseId: evidence.state.id };
}
export function main(argv = process.argv.slice(2), env = process.env) {
  const progress = { checkpoint: 'request', outcome: 'not_attempted' };
  return diagnose(progress, () => runWorkflow(argv, env, progress));
}

async function runWorkflow(argv, env, progress) {
  const tokens = capture(env);
  requireThat(
    argv.length === 7 &&
      ['preflight', 'workflow-promote'].includes(argv[0]) &&
      argv[1] === '--source' &&
      argv[3] === '--version' &&
      argv[5] === '--output',
    'promotion_arguments_invalid',
  );
  const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../..'),
    requestBytes = Buffer.from(env.PROMOTION_REQUEST ?? ''),
    r = parsePromotionRequest(requestBytes, env.R7_PUBLISH_REQUEST_SHA256),
    modeEnv = { ...env, R7_PUBLICATION_ENVIRONMENT: PUBLICATION_ENVIRONMENT },
    input = {
      repo,
      sourceCommit: argv[2],
      releaseVersion: argv[4],
      output: argv[6],
      promotionRequestBytes: requestBytes,
    };
  progress.checkpoint = 'authority';
  authority(input, modeEnv, r);
  fresh(timestamp(r.validUntil));
  progress.checkpoint = 'environment';
  await preflightPublication(r, promotionHttp(env.GITHUB_TOKEN, 'preflight').get);
  if (argv[0] === 'preflight') return { environmentAdmitted: true };
  progress.checkpoint = 'credential_isolation';
  isolate(tokens, env);
  progress.checkpoint = 'input_acquisition';
  const scratch = admitOutput(repo, input.output + '-inputs');
  await mkdir(scratch, { mode: 0o700 });
  const paths = await acquire(r.stageRequest, scratch, env);
  return promoteCandidate(
    { ...input, ...paths },
    { ...modeEnv, R7_PUBLISH_TOKEN: tokens.publisher, R7_PROTECTION_TOKEN: tokens.protection },
  );
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main()
    .then((r) => process.stdout.write(canonicalJson(r)))
    .catch((error) => {
      process.stderr.write(promotionDiagnostic(error));
      process.exitCode = 1;
    });
}
