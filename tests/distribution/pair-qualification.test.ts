import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { delimiter, join } from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { canonicalJson, sha256 } from '../../scripts/release/build-payload.format.mjs';
import {
  finalizeCandidate,
  verifyQualifiedPair,
} from '../../scripts/release/finalize-candidate.mjs';
import {
  inspectQualificationArchive,
  inspectQualificationContent,
  parseExpectedChecks,
  qualificationScopeFor,
  CHECK_MANIFEST_PATH,
  INTERNAL5_QUALIFICATION_SCOPE,
  INTERNAL7_QUALIFICATION_SCOPE,
} from '../../scripts/release/finalized-pair.format.mjs';
import {
  qualificationEvidence,
  writeQualificationEvidence,
} from '../../scripts/release/qualification-evidence.mjs';
import {
  admitQualifier,
  admitQualificationRequest,
  exactRunnerFor,
  matchRequest,
  qualifyPair,
} from '../../scripts/release/qualify-pair.mjs';
import { exactRunnerAction } from '../../scripts/release/qualification-workflow.mjs';
import { finalizationFixture } from '../release/finalization.fixtures.mjs';
import {
  originalCases,
  originalPairCapacity,
  qualificationManifest,
  qualificationManifestFor,
  ORIGINAL_PAIR_CASE_COUNT,
} from '../../runtime/tests/ActionHostTrustedProofVerifier/ManagedArchive/qualification-cases.mjs';
import {
  originalPairObservations,
  prepareOriginalPair,
} from '../../runtime/tests/ActionHostTrustedProofVerifier/ManagedArchive/qualify-original-pair.mjs';
import { createGitHubFixture } from '../../runtime/tests/ActionHostTrustedProofVerifier/ManagedArchive/github-fixture.mjs';
import { createProviderFixture } from '../../runtime/tests/ActionHostTrustedProofVerifier/ManagedArchive/provider-fixture.mjs';
import { providerKey } from '../../runtime/tests/ActionHostTrustedProofVerifier/ManagedArchive/official-platform.mjs';
import {
  caseTimingLine,
  extractCaseTimings,
} from '../../runtime/tests/ActionHostTrustedProofVerifier/ManagedArchive/case-timing.mjs';
import { residualReferenceRules } from '../../src/residual-reference-allowlist.js';

// Fake GitHub/provenance and an intercepted archive observer test the producer
// boundary. No synthetic result here is original-candidate execution evidence.
const harness = vi.hoisted(() => ({
  execute: vi.fn(),
  runner: vi.fn(),
  supported: vi.fn(),
  support: vi.fn(),
}));
vi.mock(
  '../../runtime/tests/ActionHostTrustedProofVerifier/ManagedArchive/qualify-original-pair.mjs',
  async (original) => ({
    ...(await original<object>()),
    executeOriginalPair: harness.execute,
    runnerEvidence: harness.runner,
    supportsRuntime: harness.supported,
  }),
);
vi.mock(
  '../../runtime/tests/ActionHostTrustedProofVerifier/ManagedArchive/cutover-proof.mjs',
  async (original) => ({
    ...(await original<object>()),
    prepareCutoverSupport: harness.support,
  }),
);
const roots: string[] = [];
beforeEach(() => {
  harness.execute.mockReset();
  harness.runner.mockReset();
  harness.supported.mockReset();
  harness.support.mockReset();
  harness.runner.mockResolvedValue({
    unchanged: true,
    reusable: true,
    assetCount: 7,
    actionCommit: '5'.repeat(40),
    runs: ['39972608852'],
  });
  harness.supported.mockReturnValue(true);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { force: true, recursive: true });
});

const expectedBytes = Buffer.from(canonicalJson(qualificationManifest));
const internal3Identity = {
  releaseVersion: 'v0.2.0-internal.3',
  sourceCommit: 'ed099eb05e67397dd3364de478ee8dc1e6ee5ad3',
  sourceTree: 'c2a1324fa73006ec3741cffc7ffd54b43a194018',
};
const internal5Identity = {
  releaseVersion: 'v0.2.0-internal.5',
  sourceCommit: '9ef8269297c7eaa80597a6e3af506a6ae2dcb6cc',
  sourceTree: '6dde9ec72c61c5005be75aab79fb170367711e48',
};
async function fixture() {
  const f = finalizationFixture();
  roots.push(f.root);
  vi.stubGlobal('fetch', f.fetch);
  vi.stubEnv('PATH', f.bin + delimiter + process.env.PATH);
  vi.spyOn(Date, 'now').mockReturnValue(f.now);
  const finalized = await finalizeCandidate(f.input, {});
  const pairPath = join(f.input.output, 'finalized-pair.json');
  const pairBytes = readFileSync(pairPath),
    pair = JSON.parse(pairBytes.toString());
  f.write(CHECK_MANIFEST_PATH, expectedBytes);
  const q = f.commit('Synthetic canonical V2 manifest, no operational execution');
  f.main.object.sha = q;
  f.qRun.head_sha = q;
  f.qProducer.workflowCommit = q;
  f.qArtifact.workflow_run.head_sha = q;
  const env = {
    GITHUB_EVENT_NAME: 'workflow_dispatch',
    GITHUB_REPOSITORY: pair.repository,
    GITHUB_REPOSITORY_ID: '1263978368',
    GITHUB_REF: 'refs/heads/main',
    GITHUB_WORKFLOW_REF: pair.repository + '/.github/workflows/runtime-ci.yml@refs/heads/main',
    GITHUB_WORKFLOW_SHA: q,
    GITHUB_SHA: q,
    GITHUB_RUN_ID: '301',
    GITHUB_RUN_ATTEMPT: '1',
    RUNNER_ENVIRONMENT: 'github-hosted',
    RUNNER_OS: 'Linux',
    RUNNER_ARCH: 'X64',
    QUALIFIER_COMMIT: q,
    QUALIFICATION_PAIR: pairBytes.toString(),
    QUALIFICATION_PAIR_SHA256: finalized.pairSha256,
    QUALIFICATION_REQUEST: canonicalJson(f.request),
    GITHUB_TOKEN: 'synthetic-read-only',
  };
  const inputs = join(f.root, 'qualifier-inputs'),
    artifacts = join(f.root, 'originals'),
    output = join(f.root, 'evidence-output');
  mkdirSync(inputs);
  writeFileSync(join(inputs, 'pair.json'), pairBytes);
  writeFileSync(join(inputs, 'request.json'), canonicalJson(f.request));
  for (const role of ['payload', 'metadata', 'provenance'])
    mkdirSync(join(artifacts, role), { recursive: true });
  copyFileSync(f.paths.archivePath, join(artifacts, 'payload', pair.payload.archiveName));
  writeFileSync(join(artifacts, 'payload/receipt.json'), canonicalJson(f.p.receipt));
  copyFileSync(f.paths.candidatePath, join(artifacts, 'metadata/candidate.json'));
  copyFileSync(f.paths.mapPath, join(artifacts, 'metadata/proposed-action-map.json'));
  copyFileSync(f.paths.bundlePath, join(artifacts, 'provenance/bundle.json'));
  const facts = {
    qualification_pair: {
      pair_sha256: finalized.pairSha256,
      source_commit: pair.payload.identity.sourceCommit,
      source_tree: pair.payload.identity.sourceTree,
      action_commit: pair.action.commit,
      workflow_commit: pair.producer.workflowCommit,
      map_sha256: pair.payload.proposedMapSha256,
      assets_sha256: pair.action.assetsSha256,
      original_bytes_unchanged: true,
      output_summary_parity: true,
    },
    archive_sha256: pair.payload.archiveSha256,
    archive_size: pair.payload.archiveSize,
    archive_inventory_sha256: pair.payload.inventorySha256,
    synthetic_release_projection: false,
    runner: 'ubuntu-24.04-x64',
    runtime: pair.action.runtime.policy.version,
    private_network_namespace: true,
    private_mount_namespace: true,
    outside_mounts_unchanged: true,
    privileged_payload: false,
    external_routes: 0,
    sdk_count: 0,
    live_provider_requests: 0,
    profile: 'cr1-solus-internal4-dev',
    context_format: 2,
    context_compatibility: 1,
    checked_action_assets: Object.fromEntries(
      pair.action.assets.map((asset: any) => [asset.path, asset.sha256]),
    ),
    cases: originalCases.map(({ name }) => ({
      name,
      status: 'reviewed',
      completion_status: 'reviewed',
      exit: 0,
      sends: 2,
      actual_host: true,
      outputs_sha256: sha256('synthetic complete output and summary observation'),
    })),
    direct_cutover: {
      cli_unknown_usage_cases: 3,
      direct_processes: 9,
      original_members_unchanged: true,
      linked_managed_fault_proof: false,
    },
    transactions: [{ case: 'fresh' }, { case: 'restored-second-head' }],
    official_requests: 10,
    github_requests: 20,
  };
  harness.execute.mockImplementation(async (input: any, verified: any) => {
    expect(readFileSync(input.archivePath)).toEqual(f.p.archive);
    expect(readFileSync(input.mapPath)).toEqual(f.record.mapBytes);
    expect(verified.pairBytes).toEqual(pairBytes);
    return facts;
  });
  const run = () => qualifyPair(f.repo, inputs, artifacts, output, env);
  return { f, finalized, pairBytes, pairPath, pair, q, env, inputs, artifacts, output, facts, run };
}

describe('exact-pair qualifier producer (synthetic service identities only)', () => {
  test('zero-external-request ownership admits only its three exact consumers and zero assertions', () => {
    const rule = residualReferenceRules.find((r) => r.id === 'RR-047')!;
    const field = 'live_provider_requests: 0';
    const assertion = 'assert.equal(facts.live_provider_requests, 0);';
    for (const file of [
      'runtime/tests/ActionHostTrustedProofVerifier/ManagedArchive/archive-child.mjs',
      'runtime/tests/ActionHostTrustedProofVerifier/ManagedArchive/qualify-original-pair.mjs',
      'tests/distribution/pair-qualification.test.ts',
    ])
      expect(rule.path.test(file)).toBe(true);
    expect(rule.path.test('tests/distribution/unregistered.mjs')).toBe(false);
    expect(rule.term.test(field)).toBe(true);
    expect(rule.term.test(assertion)).toBe(true);
    expect(rule.term.test(field.replace(': 0', ': 1'))).toBe(false);
    expect(rule.term.test(field.replace(': 0', ': 0.5'))).toBe(false);
    expect(rule.term.test(assertion.replace(', 0)', ', 1)'))).toBe(false);
  });
  test('exact Runner admission refuses stale pins and keeps historical pairs separate', () => {
    const selected = (releaseVersion: string, commit: string) =>
      exactRunnerFor({
        payload: { identity: { ...internal3Identity, releaseVersion } },
        action: { commit },
      });
    for (const releaseVersion of ['v0.2.0-internal.3', 'v0.2.0-internal.4']) {
      expect(selected(releaseVersion, exactRunnerAction)).toBe(true);
      expect(() => selected(releaseVersion, 'e'.repeat(40))).toThrow(
        'qualification_runner_pin_drift',
      );
    }
    expect(selected('v0.2.0-internal.2', 'e'.repeat(40))).toBe(false);
  });
  test('diagnostic release requires its exact payload and the admitted Runner source', () => {
    expect(qualificationScopeFor(internal5Identity)).toBe(INTERNAL5_QUALIFICATION_SCOPE);
    for (const drift of [
      { sourceCommit: internal3Identity.sourceCommit },
      { sourceTree: internal3Identity.sourceTree },
    ])
      expect(() => qualificationScopeFor({ ...internal5Identity, ...drift })).toThrow(
        'qualification_profile_source_drift',
      );
    const pair = {
      payload: { identity: internal5Identity },
      action: { commit: exactRunnerAction },
    };
    expect(exactRunnerFor(pair)).toBe(true);
    expect(() => exactRunnerFor({ ...pair, action: { commit: 'e'.repeat(40) } })).toThrow(
      'qualification_runner_pin_drift',
    );
  });
  test('new pair with a stale workflow pin stops before remote reads and input writes', async () => {
    const x = await fixture();
    const pair = JSON.parse(x.env.QUALIFICATION_PAIR);
    const identity = pair.payload.identity;
    const formerVersion = identity.releaseVersion;
    Object.assign(identity, internal3Identity, { releaseVersion: 'v0.2.0-internal.4' });
    identity.informationalVersion = identity.releaseVersion + '+build.' + identity.buildId;
    pair.payload.archiveName = pair.payload.archiveName.replace(
      formerVersion,
      identity.releaseVersion,
    );
    pair.qualification = { state: 'unqualified', ...qualificationScopeFor(identity) };
    const raw = canonicalJson(pair);
    const output = join(x.f.root, 'rejected-inputs');
    const githubOutput = join(x.f.root, 'rejected-github-output');
    const calls = x.f.calls.length;
    await expect(
      admitQualificationRequest(x.f.repo, output, {
        ...x.env,
        QUALIFICATION_PAIR: raw,
        QUALIFICATION_PAIR_SHA256: sha256(raw),
        GITHUB_OUTPUT: githubOutput,
      }),
    ).rejects.toThrow('qualification_runner_pin_drift');
    expect(x.f.calls).toHaveLength(calls);
    expect(existsSync(output)).toBe(false);
    expect(existsSync(githubOutput)).toBe(false);
  });
  test('canonical manifest enumerates every concrete case and all P3 groups', () => {
    const scope = qualificationScopeFor(internal3Identity);
    expect(scope).toBe(INTERNAL5_QUALIFICATION_SCOPE);
    const internal4Identity = { ...internal3Identity, releaseVersion: 'v0.2.0-internal.4' };
    expect(qualificationScopeFor(internal4Identity)).toBe(scope);
    expect(() =>
      qualificationScopeFor({ ...internal4Identity, sourceTree: 'f'.repeat(40) }),
    ).toThrow('qualification_profile_source_drift');
    const internal7Identity = {
      releaseVersion: 'v0.2.0-internal.7',
      sourceCommit: 'e8360e6297b354511cb7546ae40239837b9efe47',
      sourceTree: '37b8a09f17076799ceb1e6a550e57833921630ba',
    };
    const currentScope = qualificationScopeFor(internal7Identity);
    expect(currentScope).toBe(INTERNAL7_QUALIFICATION_SCOPE);
    const internal25Identity = {
      releaseVersion: 'v0.2.0-internal.25',
      sourceCommit: 'ce14364ad39c5569a151146f484ffa57e039c740',
      sourceTree: '5b89bbd57d2be0fbdfe2e9f8c05ba9d199c71687',
    };
    expect(qualificationScopeFor(internal25Identity)).toBe(currentScope);
    expect(() =>
      qualificationScopeFor({
        ...internal25Identity,
        sourceCommit: internal7Identity.sourceCommit,
      }),
    ).toThrow('qualification_profile_source_drift');
    expect(() =>
      qualificationScopeFor({ ...internal25Identity, sourceTree: internal7Identity.sourceTree }),
    ).toThrow('qualification_profile_source_drift');
    const internal24Identity = {
      releaseVersion: 'v0.2.0-internal.24',
      sourceCommit: 'ad52937ea9008ceaa64ebc09452b6b5b6dfb3727',
      sourceTree: '0cedffa92761de248da609d431104853a375e7fc',
    };
    expect(qualificationScopeFor(internal24Identity)).toBe(currentScope);
    expect(() =>
      qualificationScopeFor({
        ...internal24Identity,
        sourceCommit: internal7Identity.sourceCommit,
      }),
    ).toThrow('qualification_profile_source_drift');
    expect(() =>
      qualificationScopeFor({ ...internal24Identity, sourceTree: internal7Identity.sourceTree }),
    ).toThrow('qualification_profile_source_drift');
    const internal23Identity = {
      releaseVersion: 'v0.2.0-internal.23',
      sourceCommit: '45a3aebf8ab15e3aa6da54c48dba0130d819c33e',
      sourceTree: '676b17029d705ac95be7e8ac95e83e65cadf4276',
    };
    expect(qualificationScopeFor(internal23Identity)).toBe(currentScope);
    expect(() =>
      qualificationScopeFor({
        ...internal23Identity,
        sourceCommit: internal7Identity.sourceCommit,
      }),
    ).toThrow('qualification_profile_source_drift');
    expect(() =>
      qualificationScopeFor({ ...internal23Identity, sourceTree: internal7Identity.sourceTree }),
    ).toThrow('qualification_profile_source_drift');
    const internal22Identity = {
      releaseVersion: 'v0.2.0-internal.22',
      sourceCommit: 'd4bc1ca77d6203472136614d40531e31dba5a59e',
      sourceTree: '903d774f19770e0c66589e0f5be69bb78cf9bff4',
    };
    expect(qualificationScopeFor(internal22Identity)).toBe(currentScope);
    expect(() =>
      qualificationScopeFor({
        ...internal22Identity,
        sourceCommit: internal7Identity.sourceCommit,
      }),
    ).toThrow('qualification_profile_source_drift');
    expect(() =>
      qualificationScopeFor({ ...internal22Identity, sourceTree: internal7Identity.sourceTree }),
    ).toThrow('qualification_profile_source_drift');
    const internal21Identity = {
      releaseVersion: 'v0.2.0-internal.21',
      sourceCommit: 'a55cfd7f4e47965333a2813d04537aa7552fefbd',
      sourceTree: '430d85b6ec7e037e3add294885e7a09ff4d600df',
    };
    expect(qualificationScopeFor(internal21Identity)).toBe(currentScope);
    expect(() =>
      qualificationScopeFor({
        ...internal21Identity,
        sourceCommit: internal7Identity.sourceCommit,
      }),
    ).toThrow('qualification_profile_source_drift');
    expect(() =>
      qualificationScopeFor({ ...internal21Identity, sourceTree: internal7Identity.sourceTree }),
    ).toThrow('qualification_profile_source_drift');
    const internal20Identity = {
      releaseVersion: 'v0.2.0-internal.20',
      sourceCommit: 'a6fe526feb467edcad0c5cdea8f5b6109bbf92eb',
      sourceTree: '19e155767065255577dc5e1045f8e4050f105306',
    };
    expect(qualificationScopeFor(internal20Identity)).toBe(currentScope);
    expect(() =>
      qualificationScopeFor({
        ...internal20Identity,
        sourceCommit: internal7Identity.sourceCommit,
      }),
    ).toThrow('qualification_profile_source_drift');
    expect(() =>
      qualificationScopeFor({ ...internal20Identity, sourceTree: internal7Identity.sourceTree }),
    ).toThrow('qualification_profile_source_drift');
    const internal19Identity = {
      releaseVersion: 'v0.2.0-internal.19',
      sourceCommit: 'c7eb5f0df1d8438bf69b84b3b2418d56387cfe02',
      sourceTree: '4e82565429a9ce5e8edd1a9fd38e958a3a7c3a7c',
    };
    expect(qualificationScopeFor(internal19Identity)).toBe(currentScope);
    expect(() =>
      qualificationScopeFor({
        ...internal19Identity,
        sourceCommit: internal7Identity.sourceCommit,
      }),
    ).toThrow('qualification_profile_source_drift');
    expect(() =>
      qualificationScopeFor({ ...internal19Identity, sourceTree: internal7Identity.sourceTree }),
    ).toThrow('qualification_profile_source_drift');
    const internal18Identity = {
      releaseVersion: 'v0.2.0-internal.18',
      sourceCommit: '43c59d103bbfd301802bd83710147ac3e0c48579',
      sourceTree: 'baaa742beac207cd9801b5a59ceed9fa74842a3d',
    };
    expect(qualificationScopeFor(internal18Identity)).toBe(currentScope);
    expect(() =>
      qualificationScopeFor({
        ...internal18Identity,
        sourceCommit: internal7Identity.sourceCommit,
      }),
    ).toThrow('qualification_profile_source_drift');
    expect(() =>
      qualificationScopeFor({ ...internal18Identity, sourceTree: internal7Identity.sourceTree }),
    ).toThrow('qualification_profile_source_drift');
    const internal17Identity = {
      releaseVersion: 'v0.2.0-internal.17',
      sourceCommit: '676f24ad1f0cc1bc8445d92f0c51c0d5ed5943ac',
      sourceTree: 'ac1c05fd29a33abb8a64006042cb30cd7c50346c',
    };
    expect(qualificationScopeFor(internal17Identity)).toBe(currentScope);
    expect(() =>
      qualificationScopeFor({
        ...internal17Identity,
        sourceCommit: internal7Identity.sourceCommit,
      }),
    ).toThrow('qualification_profile_source_drift');
    expect(() =>
      qualificationScopeFor({ ...internal17Identity, sourceTree: internal7Identity.sourceTree }),
    ).toThrow('qualification_profile_source_drift');
    const internal16Identity = {
      releaseVersion: 'v0.2.0-internal.16',
      sourceCommit: 'ffeb67a95b034f1a5ed1e6413b260eba67b74118',
      sourceTree: 'bc7c53bd58b16513239da382d8a2457ef7d6c61a',
    };
    expect(qualificationScopeFor(internal16Identity)).toBe(currentScope);
    expect(() =>
      qualificationScopeFor({
        ...internal16Identity,
        sourceCommit: internal7Identity.sourceCommit,
      }),
    ).toThrow('qualification_profile_source_drift');
    expect(() =>
      qualificationScopeFor({
        ...internal16Identity,
        sourceTree: internal7Identity.sourceTree,
      }),
    ).toThrow('qualification_profile_source_drift');
    const internal15Identity = {
      releaseVersion: 'v0.2.0-internal.15',
      sourceCommit: 'f1cd648fe2716d0035deabec1c7a2c731868823a',
      sourceTree: 'd1226b556c23f09df763d1a9afd9d6305a55c550',
    };
    expect(qualificationScopeFor(internal15Identity)).toBe(currentScope);
    expect(() =>
      qualificationScopeFor({
        ...internal15Identity,
        sourceCommit: internal7Identity.sourceCommit,
      }),
    ).toThrow('qualification_profile_source_drift');
    const internal14Identity = {
      releaseVersion: 'v0.2.0-internal.14',
      sourceCommit: '9f691423c0aa39dad0a0887cca32502c53d2286f',
      sourceTree: '961ae9a31f44065abb0a694b108e23ad200481ae',
    };
    expect(qualificationScopeFor(internal14Identity)).toBe(currentScope);
    expect(() =>
      qualificationScopeFor({
        ...internal14Identity,
        sourceCommit: internal7Identity.sourceCommit,
      }),
    ).toThrow('qualification_profile_source_drift');
    const internal13Identity = {
      releaseVersion: 'v0.2.0-internal.13',
      sourceCommit: '410a6d136006373db8e824efcff2c690fbe70f59',
      sourceTree: '71e4e1f3236c76860b2514da7bdcb85b1e110e2c',
    };
    expect(qualificationScopeFor(internal13Identity)).toBe(currentScope);
    expect(() =>
      qualificationScopeFor({
        ...internal13Identity,
        sourceCommit: internal7Identity.sourceCommit,
      }),
    ).toThrow('qualification_profile_source_drift');
    const internal12Identity = {
      releaseVersion: 'v0.2.0-internal.12',
      sourceCommit: '610a835ab6a6037cc7a90e7814c6735fa20b4d3d',
      sourceTree: 'dbd78b2f1f3410323962406d34af478e3181f1c2',
    };
    expect(qualificationScopeFor(internal12Identity)).toBe(currentScope);
    expect(() =>
      qualificationScopeFor({
        ...internal12Identity,
        sourceCommit: internal7Identity.sourceCommit,
      }),
    ).toThrow('qualification_profile_source_drift');
    const internal11Identity = {
      releaseVersion: 'v0.2.0-internal.11',
      sourceCommit: 'a571b19136d2c9e2656f13e8014abb2c21e8d896',
      sourceTree: '51de0855534f66fe9b75bbf1cc599e3d237865ef',
    };
    expect(qualificationScopeFor(internal11Identity)).toBe(currentScope);
    expect(() =>
      qualificationScopeFor({
        ...internal11Identity,
        sourceCommit: internal7Identity.sourceCommit,
      }),
    ).toThrow('qualification_profile_source_drift');
    const internal10Identity = {
      releaseVersion: 'v0.2.0-internal.10',
      sourceCommit: '2b8ffe4b562626ac33c7856d4db9177d3331a4e9',
      sourceTree: '36e57ce5daba5e8bd0d65ec8cd64ba18cb0e4cd9',
    };
    expect(qualificationScopeFor(internal10Identity)).toBe(currentScope);
    expect(() =>
      qualificationScopeFor({
        ...internal10Identity,
        sourceCommit: internal7Identity.sourceCommit,
      }),
    ).toThrow('qualification_profile_source_drift');
    const internal9Identity = {
      releaseVersion: 'v0.2.0-internal.9',
      sourceCommit: 'e3e3848919cd71950e0f89957c8c62141bbc2dac',
      sourceTree: '0d819751f57b1fd43522296aa0b43cffbf5d0275',
    };
    expect(qualificationScopeFor(internal9Identity)).toBe(currentScope);
    expect(() =>
      qualificationScopeFor({ ...internal9Identity, sourceCommit: internal7Identity.sourceCommit }),
    ).toThrow('qualification_profile_source_drift');
    const internal8Identity = {
      releaseVersion: 'v0.2.0-internal.8',
      sourceCommit: '0bb49f87b3dd2b342782ff64c58235e3c6bef3bb',
      sourceTree: '5d6891c665bb8d0e7680482eb696be3902f25bfc',
    };
    expect(qualificationScopeFor(internal8Identity)).toBe(currentScope);
    expect(() =>
      qualificationScopeFor({ ...internal8Identity, sourceCommit: internal7Identity.sourceCommit }),
    ).toThrow('qualification_profile_source_drift');
    for (const drift of [
      { sourceCommit: internal3Identity.sourceCommit },
      { sourceTree: internal3Identity.sourceTree },
    ])
      expect(() => qualificationScopeFor({ ...internal7Identity, ...drift })).toThrow(
        'qualification_profile_source_drift',
      );
    const bytes = readFileSync(CHECK_MANIFEST_PATH);
    expect(bytes).toEqual(Buffer.from(canonicalJson(qualificationManifestFor(currentScope))));
    expect(() => parseExpectedChecks(bytes, scope)).toThrow('qualification_checks_invalid');
    const manifest = parseExpectedChecks(bytes, currentScope);
    expect(originalCases).toHaveLength(50);
    expect(manifest.checks).toHaveLength(60);
    for (const variant of ['automatic', 'manual'])
      expect(originalCases.filter((c) => c.name.startsWith('h1-' + variant))).toHaveLength(3);
    expect(new Set(manifest.checks.map((c: any) => c.id)).size).toBe(60);
    expect(parseExpectedChecks(expectedBytes).checks).toEqual(manifest.checks);
    expect(() => parseExpectedChecks(bytes)).toThrow('qualification_checks_invalid');
    expect(() => parseExpectedChecks(expectedBytes, scope)).toThrow('qualification_checks_invalid');
    expect(() =>
      qualificationScopeFor({ ...internal3Identity, sourceCommit: 'f'.repeat(40) }),
    ).toThrow('qualification_profile_source_drift');
  });
  test('producer authenticates originals first and its official uploader ZIP roundtrips through unchanged P3', async () => {
    const x = await fixture();
    expect(await x.run()).toMatchObject({ passed: true, qualified: false });
    expect(harness.execute).toHaveBeenCalledTimes(1);
    const receiptBytes = readFileSync(join(x.output, 'receipt.json'));
    const r = JSON.parse(receiptBytes.toString());
    expect(r.checkCount).toBe(60);
    expect(r.producer.workflowCommit).toBe(x.q);
    const moduleUrl = new URL(
      '../../node_modules/@actions/artifact/lib/internal/upload/zip.js',
      import.meta.url,
    );
    const { createZipUploadStream } = await import(/* @vite-ignore */ moduleUrl.href);
    const names = [
      'receipt.json',
      'case-results.json',
      ...qualificationManifest.checks.map((c) => 'evidence/' + c.id + '.json'),
    ];
    const stream = await createZipUploadStream(
      names.map((name) => ({
        sourcePath: join(x.output, name),
        destinationPath: name,
        stats: statSync(join(x.output, name)),
      })),
      0,
    );
    const chunks = [];
    for await (const chunk of stream) chunks.push(chunk);
    const archive = Buffer.concat(chunks),
      archivePath = join(x.f.root, 'qualification.zip');
    writeFileSync(archivePath, archive);
    const parsed = inspectQualificationArchive(archive, sha256(archive));
    expect(
      inspectQualificationContent({
        pairBytes: x.pairBytes,
        pairSha256: x.finalized.pairSha256,
        expectedChecksBytes: expectedBytes,
        receiptSha256: sha256(receiptBytes),
        ...parsed,
      }),
    ).toMatchObject({ contentVerified: true, operationallyQualified: false });
    x.f.qArtifact.digest = 'sha256:' + sha256(archive);
    x.f.qArtifact.size_in_bytes = archive.length;
    // Fake API authentication exercises the entire P3 consumer interface; real
    // GitHub cannot authenticate these synthetic run/commit/artifact identities.
    expect(
      await verifyQualifiedPair(
        {
          ...x.f.input,
          pairPath: x.pairPath,
          pairSha256: x.finalized.pairSha256,
          qualifierCommit: x.q,
          qualificationArchivePath: archivePath,
          qualificationSha256: sha256(archive),
          qualificationId: '401',
          receiptSha256: sha256(receiptBytes),
        },
        {},
      ),
    ).toMatchObject({ qualified: true, checkCount: 60 });
    expect(x.f.calls.every((c: any) => c.method === 'GET')).toBe(true);
    expect(readFileSync(x.pairPath)).toEqual(x.pairBytes);
  });
  test('awaits admitted map regeneration even though historical bytes changed', async () => {
    const x = await fixture();
    harness.runner.mockResolvedValue({
      unchanged: false,
      reusable: true,
      reuseMode: 'authenticated-map-regeneration',
      actionCommit: '5'.repeat(40),
      assetCount: 7,
    });
    expect(await x.run()).toMatchObject({ passed: true, qualified: false });
    expect(harness.execute).toHaveBeenCalledOnce();
  });
  test.each([
    'throw-after-work',
    'missing-case',
    'duplicate-case',
    'wrong-pair',
    'escaped-route',
    'missing-close',
    'changed-map',
    'wrong-profile',
    'missing-output-observation',
  ])('unknown or failed execution publishes no receipt: %s', async (kind) => {
    const x = await fixture();
    if (kind === 'throw-after-work')
      harness.execute.mockRejectedValue(new Error('PRIVATE_PARTIAL_SCOPE'));
    if (kind === 'missing-case') x.facts.cases.pop();
    if (kind === 'duplicate-case') x.facts.cases[1] = x.facts.cases[0]!;
    if (kind === 'wrong-pair') x.facts.qualification_pair.pair_sha256 = 'f'.repeat(64);
    if (kind === 'escaped-route') x.facts.external_routes = 1;
    if (kind === 'missing-close') x.facts.outside_mounts_unchanged = false;
    if (kind === 'changed-map') x.facts.qualification_pair.map_sha256 = 'f'.repeat(64);
    if (kind === 'wrong-profile') x.facts.profile = 'native-64';
    if (kind === 'missing-output-observation') delete (x.facts.cases[0] as any).outputs_sha256;
    await expect(x.run()).rejects.toThrow();
    expect(existsSync(x.output)).toBe(false);
  });
  test.each(['runner', 'runtime'])(
    'known pre-execution %s denial records performed scope and never runs B',
    async (kind) => {
      const x = await fixture();
      if (kind === 'runner')
        harness.runner.mockResolvedValue({ unchanged: false, reusable: false, assetCount: 7 });
      else harness.supported.mockReturnValue(false);
      expect(await x.run()).toMatchObject({ passed: false, qualified: false });
      expect(harness.execute).not.toHaveBeenCalled();
      const receipt = JSON.parse(readFileSync(join(x.output, 'receipt.json'), 'utf8'));
      const results = JSON.parse(readFileSync(join(x.output, 'case-results.json'), 'utf8'));
      expect(receipt.result).toBe('refusal');
      expect(results.checks.find((c: any) => c.id === 'pair-authentication').status).toBe('pass');
      expect(
        results.checks.find(
          (c: any) => c.id === (kind === 'runner' ? 'composite-runner-reuse' : 'runtime-only'),
        ).status,
      ).toBe('refused');
      expect(
        results.checks
          .filter((c: any) => c.id.startsWith('case-'))
          .every((c: any) => c.status === 'not-run' && c.evidenceSha256 === null),
      ).toBe(true);
    },
  );
  test.each(['archive', 'map', 'provenance', 'source', 'version', 'platform', 'member', 'asset'])(
    'full P3 original admission refuses %s drift before runtime',
    async (kind) => {
      const x = await fixture();
      if (kind === 'archive' || kind === 'member')
        writeFileSync(join(x.artifacts, 'payload', x.pair.payload.archiveName), 'substitute');
      if (kind === 'map')
        writeFileSync(join(x.artifacts, 'metadata/proposed-action-map.json'), '{}');
      if (kind === 'provenance') {
        x.f.cert.buildSignerDigest = 'f'.repeat(40);
        x.f.saveGh();
      }
      if (kind === 'asset') x.pair.action.assets[0].sha256 = 'f'.repeat(64);
      if (['source', 'version', 'platform'].includes(kind))
        x.pair.payload.identity[
          kind === 'source' ? 'sourceCommit' : kind === 'version' ? 'releaseVersion' : 'platform'
        ] =
          kind === 'source' ? 'f'.repeat(40) : kind === 'version' ? 'v9.9.9-internal.1' : 'win-x64';
      if (['source', 'version', 'platform', 'asset'].includes(kind)) {
        const bytes = Buffer.from(canonicalJson(x.pair));
        writeFileSync(join(x.inputs, 'pair.json'), bytes);
        x.env.QUALIFICATION_PAIR_SHA256 = sha256(bytes);
      }
      await expect(x.run()).rejects.toThrow();
      expect(harness.execute).not.toHaveBeenCalled();
      expect(existsSync(x.output)).toBe(false);
    },
  );
  test('pre-download request uses exact three authenticated original storage identities and exclusive output', async () => {
    const x = await fixture(),
      admitted = join(x.f.root, 'admitted');
    expect(await admitQualificationRequest(x.f.repo, admitted, x.env)).toMatchObject({
      admitted: true,
      qualified: false,
    });
    expect(readFileSync(join(admitted, 'pair.json'))).toEqual(x.pairBytes);
    await expect(admitQualificationRequest(x.f.repo, admitted, x.env)).rejects.toThrow();
    expect(() => matchRequest(x.pair, { ...x.f.request, metadataId: '999' })).toThrow(
      'qualification_request_drift',
    );
  });
  test.each([
    ['GITHUB_EVENT_NAME', 'pull_request'],
    ['GITHUB_EVENT_NAME', 'push'],
    ['GITHUB_REF', 'refs/heads/other'],
    ['GITHUB_REPOSITORY_ID', '42'],
    ['GITHUB_REPOSITORY', 'other/repo'],
    ['GITHUB_WORKFLOW_SHA', 'f'.repeat(40)],
    ['GITHUB_SHA', 'f'.repeat(40)],
    ['RUNNER_ENVIRONMENT', 'self-hosted'],
    ['RUNNER_ARCH', 'ARM64'],
    ['RUNNER_OS', 'Windows'],
    ['GITHUB_WORKFLOW_REF', 'other'],
    ['GITHUB_RUN_ATTEMPT', '0'],
    ['GITHUB_RUN_ID', '01'],
  ])('refuses operational context drift %s=%s', async (key, value) => {
    const x = await fixture();
    expect(() => admitQualifier(x.f.repo, x.q, { ...x.env, [key]: value })).toThrow();
  });
  test('output cannot overwrite an earlier receipt and no all-not-run fallback exists', async () => {
    const x = await fixture();
    const producer = admitQualifier(x.f.repo, x.q, x.env);
    const observations = originalPairObservations(x.facts, x.pair, x.finalized.pairSha256);
    observations.set('pair-authentication', { status: 'pass', observation: {} });
    observations.set('composite-runner-reuse', { status: 'pass', observation: {} });
    const content = qualificationEvidence({
      pairBytes: x.pairBytes,
      pairSha256: x.finalized.pairSha256,
      expectedChecksBytes: expectedBytes,
      producer,
      executionKind: 'synthetic',
      observations,
    });
    await writeQualificationEvidence(x.output, x.f.repo, content);
    await expect(writeQualificationEvidence(x.output, x.f.repo, content)).rejects.toThrow();
    expect(() =>
      qualificationEvidence({
        pairBytes: x.pairBytes,
        pairSha256: x.finalized.pairSha256,
        expectedChecksBytes: expectedBytes,
        producer,
        executionKind: 'synthetic',
        observations: new Map(),
      }),
    ).toThrow('qualification_scope_unknown');
  });
  test('materializes exact archive, original receipt and eight T blobs without managed build/probe paths', async () => {
    const x = await fixture(),
      root = join(x.f.root, 'consumer');
    mkdirSync(root);
    const input = {
      ...x.f.input,
      pairSha256: x.finalized.pairSha256,
      receiptPath: join(x.artifacts, 'payload/receipt.json'),
    };
    await prepareOriginalPair(root, input, { pair: x.pair, pairBytes: x.pairBytes }, {});
    expect(readFileSync(join(root, 'package', x.pair.payload.archiveName))).toEqual(x.f.p.archive);
    expect(readFileSync(join(root, 'package/receipt.json'))).toEqual(
      readFileSync(input.receiptPath),
    );
    for (const asset of x.pair.action.assets)
      expect(sha256(readFileSync(join(root, 'action-assets', asset.path)))).toBe(asset.sha256);
    expect(harness.support).toHaveBeenCalledWith(root, x.f.repo, {}, { originalPair: true });
    const code = readFileSync(
      'runtime/tests/ActionHostTrustedProofVerifier/ManagedArchive/qualify-original-pair.mjs',
      'utf8',
    );
    expect(code).not.toContain("'publish'");
    expect(code).not.toContain('build-managed');
    const child = readFileSync(
      'runtime/tests/ActionHostTrustedProofVerifier/ManagedArchive/archive-child.mjs',
      'utf8',
    );
    expect(child).toContain("fresh.status !== 'reviewed' && !pair");
  });
  test('Runner reuse checks actual blobs and refuses stale map-only binding or changed metadata', async () => {
    const x = await fixture();
    const actual = await vi.importActual<
      typeof import('../../runtime/tests/ActionHostTrustedProofVerifier/ManagedArchive/qualify-original-pair.mjs')
    >(
      '../../runtime/tests/ActionHostTrustedProofVerifier/ManagedArchive/qualify-original-pair.mjs',
    );
    const repo = join(x.f.root, 'runner-source');
    execFileSync('git', ['clone', '--shared', '--no-checkout', '--quiet', process.cwd(), repo]);
    const git = (...args: string[]) =>
      execFileSync('git', args, { cwd: repo, stdio: ['ignore', 'pipe', 'pipe'] })
        .toString()
        .trim();
    git('config', 'user.name', 'Synthetic fixture');
    git('config', 'user.email', 'fixture@example.invalid');
    // This positive exercises exact historical assets, independently of the current bound map.
    git('read-tree', actual.RUNNER_ACTION);
    const head = actual.RUNNER_ACTION;
    expect(await actual.runnerEvidence(repo, { action: { commit: head } })).toMatchObject({
      unchanged: true,
      reusable: true,
    });
    const action = '.github/actions/agentic-pr-review';
    mkdirSync(join(repo, action), { recursive: true });
    writeFileSync(join(repo, action, 'payload-map.json'), '{"synthetic":"binding-only"}');
    git('add', action + '/payload-map.json');
    git('commit', '-qm', 'Synthetic map-only binding');
    expect(
      (await actual.runnerEvidence(repo, { action: { commit: git('rev-parse', 'HEAD') } }))
        .reusable,
    ).toBe(false);
    writeFileSync(join(repo, action, 'action.yml'), 'changed composition');
    git('add', action + '/action.yml');
    git('commit', '-qm', 'Synthetic changed metadata');
    expect(
      (await actual.runnerEvidence(repo, { action: { commit: git('rev-parse', 'HEAD') } }))
        .reusable,
    ).toBe(false);
  }, 30_000);
});

describe('bounded provider scripts and pair-only case timing', () => {
  function body() {
    return {
      model: 'deepseek-flash',
      max_tokens: 1024,
      stream: false,
      thinking: { type: 'enabled' },
      reasoning_effort: 'high',
      tools: ['list_changed_files', 'list_files', 'read_diff', 'read_file', 'search_text'].map(
        (name) => ({ type: 'function', function: { name } }),
      ),
      messages: [{ role: 'user', content: 'review' }] as any[],
    };
  }
  async function send(provider: any, document: any) {
    const request = Object.assign(Readable.from([Buffer.from(JSON.stringify(document))]), {
      url: '/chat/completions',
      method: 'POST',
      headers: { authorization: 'Bearer ' + providerKey },
    });
    const response = {
      bytes: Buffer.alloc(0),
      writeHead() {
        return this;
      },
      end(bytes: Buffer) {
        this.bytes = bytes;
        return this;
      },
    };
    await provider.handle(request, response);
    return JSON.parse(response.bytes.toString());
  }
  test('six-call useful script returns six associated observations using every admitted tool', async () => {
    const provider = createProviderFixture(createGitHubFixture('workflow'));
    provider.configure('useful-six', null);
    const document = body(),
      calls = [];
    for (let turn = 0; turn < 6; turn++) {
      const response = await send(provider, document),
        message = response.choices[0].message;
      document.messages.push(message);
      if (turn < 5) {
        expect(response.choices[0].finish_reason).toBe('tool_calls');
        for (const call of message.tool_calls) {
          calls.push(call.function.name);
          document.messages.push({
            role: 'tool',
            tool_call_id: call.id,
            content: JSON.stringify({
              observation_id: 'synthetic-observation',
              path: 'Caller.cs',
              content: 'Lookup.Find(key).Trim()',
            }),
          });
        }
      } else expect(JSON.parse(message.content).findings).toHaveLength(1);
    }
    expect(calls).toHaveLength(6);
    expect(new Set(calls).size).toBe(5);
    expect(provider.receipts.at(-1)).toMatchObject({ sends: 6, tools: 6 });
    await expect(send(provider, document)).rejects.toThrow();
  });
  test('current archive fixture exposes exactly one malformed Final repair turn', async () => {
    const provider = createProviderFixture(createGitHubFixture('workflow'));
    provider.configure('malformed-final-repair', null);
    const document = body();
    const toolTurn = (await send(provider, document)).choices[0].message;
    document.messages.push(toolTurn);
    for (const call of toolTurn.tool_calls) {
      document.messages.push({
        role: 'tool',
        tool_call_id: call.id,
        content: JSON.stringify({
          observation_id: 'synthetic-observation',
          path: 'Caller.cs',
          content: 'Lookup.Find(key).Trim()',
        }),
      });
    }
    const malformed = (await send(provider, document)).choices[0].message;
    expect(malformed.content).toBe('{');
    document.messages.push(malformed, {
      role: 'user',
      content: 'The final review JSON failed format validation.',
    });
    expect((await send(provider, document)).choices[0].message.content).toBe('{');
    expect(provider.count).toBe(3);
    await expect(send(provider, document)).rejects.toThrow();
  });
  test.each([
    ['tool-capacity', 3],
    ['call-capacity', 1],
    ['batch-capacity', 4],
  ])('capacity script %s proposes a bounded concrete batch', async (mode, count) => {
    const provider = createProviderFixture(createGitHubFixture('workflow'));
    provider.configure(mode, null);
    expect((await send(provider, body())).choices[0].message.tool_calls).toHaveLength(count);
  });
  test.each([
    ['tool-capacity', 16],
    ['call-capacity', 1],
    ['batch-capacity', 17],
  ])('internal.3 capacity script %s uses its bound batch limit', async (mode, count) => {
    const provider = createProviderFixture(
      createGitHubFixture('workflow'),
      undefined,
      originalPairCapacity(INTERNAL5_QUALIFICATION_SCOPE.profile),
    );
    provider.configure(mode, null);
    expect((await send(provider, body())).choices[0].message.tool_calls).toHaveLength(count);
  });
  test.each([null, 'managed-batch-capacity', 'managed-tool-capacity', 'managed-call-capacity'])(
    'actual capacity oracle preserves provider outcome accounting: %s',
    async (wrongCounter) => {
      const source = readFileSync(
        'runtime/tests/ActionHostTrustedProofVerifier/ManagedArchive/archive-child.mjs',
        'utf8',
      );
      const extract = (start: string, end: string) => {
        expect(source.split(start)).toHaveLength(2);
        expect(source.split(end)).toHaveLength(2);
        const begin = source.indexOf(start),
          finish = source.indexOf(end, begin);
        expect(finish).toBeGreaterThan(begin);
        return source.slice(begin, finish);
      };
      const helper = extract(
        '  function assertAccounting(',
        '  async function diagnosePreparation(',
      );
      const loop = extract(
        '    for (const [name, mode, sends, termination',
        '    for (const [name, review, expectedSends] of [',
      );
      const accounting = new Function('assert', helper + '\nreturn assertAccounting;')(assert);
      const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
      const execute = new AsyncFunction(
        'assert',
        'official',
        'github',
        'provider',
        'run',
        'inspectTransaction',
        'assertAccounting',
        'capacity',
        loop,
      );
      // Independent contract vectors: successful exchanges followed by local
      // stops differ from the provider's rejection of a four-tool response.
      const vectors: Record<string, [number, number]> = {
        'managed-tool-capacity': [3, 0],
        'managed-call-capacity': [6, 0],
        'managed-batch-capacity': [1, 1],
      };
      const provider = { count: 0 },
        derived: string[] = [];
      const run = async (name: string) => {
        const [sends, failed] = vectors[name]!;
        provider.count = sends;
        return {
          status: 'agent_result_invalid',
          reported: {
            'termination-reason': 'resource_limit',
            'model-calls': String(sends),
            'provider-attempts': String(sends),
            'provider-retries': '0',
            'provider-failed-attempts': String(name === wrongCounter ? 1 - failed : failed),
            'input-tokens': String(sends * 10),
            'input-cache-hit-tokens': String(sends * 4),
            'input-cache-miss-tokens': String(sends * 6),
            'output-tokens': String(sends * 5),
          },
          records: [{ kind: 'launch', document: { name } }],
        };
      };
      const result = (capacity: ReturnType<typeof originalPairCapacity>) =>
        execute(
          assert,
          { restore() {} },
          { writes: 0, restore() {} },
          provider,
          run,
          async (mode: string, launch: { name: string }) => {
            assert.equal(mode, 'derive');
            derived.push(launch.name);
            return { records: [] };
          },
          accounting,
          capacity,
        );
      const historical = originalPairCapacity(qualificationManifest.scope.profile);
      if (wrongCounter) await expect(result(historical)).rejects.toThrow();
      else {
        await expect(result(historical)).resolves.toBeUndefined();
        expect(derived).toEqual(Object.keys(vectors));
        derived.length = 0;
        vectors['managed-tool-capacity'] = [5, 0];
        vectors['managed-call-capacity'] = [32, 0];
        await expect(
          result(originalPairCapacity(INTERNAL5_QUALIFICATION_SCOPE.profile)),
        ).resolves.toBeUndefined();
        expect(derived).toEqual(Object.keys(vectors));
      }
    },
  );
  test('pair count is explicit; historical timing still refuses case42', () => {
    const value = {
      kind: 'apr-d5-case-timing-v1',
      role: 'first',
      ordinal: 42,
      elapsed_ms: 1,
      role_elapsed_ms: 1,
      closed: true,
      watchdog_fired: false,
    };
    expect(() => caseTimingLine(value)).toThrow();
    const lines = Array.from({ length: ORIGINAL_PAIR_CASE_COUNT }, (_, i) =>
      caseTimingLine({ ...value, ordinal: i + 1 }, { maximumCases: ORIGINAL_PAIR_CASE_COUNT }),
    );
    expect(
      extractCaseTimings(lines.join('\n'), 'first', { maximumCases: ORIGINAL_PAIR_CASE_COUNT }),
    ).toHaveLength(50);
    expect(() =>
      caseTimingLine({ ...value, ordinal: 51 }, { maximumCases: ORIGINAL_PAIR_CASE_COUNT }),
    ).toThrow();
  });
});
