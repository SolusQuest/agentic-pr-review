import { crc32, inflateRawSync } from 'node:zlib';
import {
  canonicalJson,
  sha256,
  MANAGED_LIMITS,
  validateReleaseVersion,
} from './build-payload.format.mjs';
import {
  CAPS,
  REPOSITORY,
  decimal,
  hex,
  parseCanonical,
  requireThat,
  validateProducer,
  validateQualificationProducer,
  validateStorage,
} from './candidate.mjs';
import { GH_VERSION, PREDICATE_TYPE, SIGNER } from './verify-provenance.mjs';

// P1's receipt parser remains the authority for original archive identity.
// This release-only projection is checked against its real producer in fixtures.
export function managedArchiveName(version) {
  return 'agentic-pr-review-' + validateReleaseVersion(version) + '-linux-x64-managed.tar.gz';
}

export const PAIR_LIMITS = Object.freeze({
  pair: 16 * 1024,
  request: 4096,
  receipt: 16 * 1024,
  expectedChecks: 32 * 1024,
  results: 64 * 1024,
  evidence: 4096,
  cases: 128,
  qualificationArtifact: 1024 * 1024,
});
export const ACTION_ROOT = '.github/actions/agentic-pr-review';
export const CHECK_MANIFEST_PATH = 'scripts/release/qualification-checks.json';
export const ACTION_ASSETS = Object.freeze(
  [
    ['action.yml', 64 * 1024],
    ['payload-map.json', CAPS.map],
    ['internal/action.yml', 64 * 1024],
    ['internal/prepare/action.yml', 64 * 1024],
    ['internal/dist/index.js', 8 * 1024 * 1024],
    ['internal/dist/sdk-upload.js', 8 * 1024 * 1024],
    ['internal/dist/prepare.js', 8 * 1024 * 1024],
    ['internal/dist/cleanup.js', 8 * 1024 * 1024],
  ].map(Object.freeze),
);
export const CHECK_GROUPS = Object.freeze([
  'original-archive',
  'composite-assets',
  'trusted-runtime-no-sdk',
  'managed-loading',
  'fresh-restored-review',
  'read-only-tools',
  'publication-state-ordering',
  'reset-stale-denied',
  'incomplete-capacity-cancel-failure',
  'outputs-accounting-parity',
  'external-confinement',
]);
export const QUALIFICATION_SCOPE = Object.freeze({
  id: 'r7-v2-managed-pair',
  profile: 'cr1-solus-internal4-dev',
  contextFormat: 2,
  contextCompatibility: 1,
  groups: CHECK_GROUPS,
});
export const INTERNAL5_QUALIFICATION_SCOPE = Object.freeze({
  ...QUALIFICATION_SCOPE,
  profile: 'cr1-solus-internal5-cap',
});
export const INTERNAL7_QUALIFICATION_SCOPE = Object.freeze({
  ...QUALIFICATION_SCOPE,
  profile: 'cr1-solus-internal7-cap',
});
export function qualificationScopeFor(identity) {
  const version = identity?.releaseVersion;
  if (version === 'v0.2.0-internal.25') {
    requireThat(
      identity.sourceCommit === 'ce14364ad39c5569a151146f484ffa57e039c740' &&
        identity.sourceTree === '5b89bbd57d2be0fbdfe2e9f8c05ba9d199c71687',
      'qualification_profile_source_drift',
    );
    return INTERNAL7_QUALIFICATION_SCOPE;
  }
  if (version === 'v0.2.0-internal.24') {
    requireThat(
      identity.sourceCommit === 'ad52937ea9008ceaa64ebc09452b6b5b6dfb3727' &&
        identity.sourceTree === '0cedffa92761de248da609d431104853a375e7fc',
      'qualification_profile_source_drift',
    );
    return INTERNAL7_QUALIFICATION_SCOPE;
  }
  if (version === 'v0.2.0-internal.23') {
    requireThat(
      identity.sourceCommit === '45a3aebf8ab15e3aa6da54c48dba0130d819c33e' &&
        identity.sourceTree === '676b17029d705ac95be7e8ac95e83e65cadf4276',
      'qualification_profile_source_drift',
    );
    return INTERNAL7_QUALIFICATION_SCOPE;
  }
  if (version === 'v0.2.0-internal.22') {
    requireThat(
      identity.sourceCommit === 'd4bc1ca77d6203472136614d40531e31dba5a59e' &&
        identity.sourceTree === '903d774f19770e0c66589e0f5be69bb78cf9bff4',
      'qualification_profile_source_drift',
    );
    return INTERNAL7_QUALIFICATION_SCOPE;
  }
  if (version === 'v0.2.0-internal.21') {
    requireThat(
      identity.sourceCommit === 'a55cfd7f4e47965333a2813d04537aa7552fefbd' &&
        identity.sourceTree === '430d85b6ec7e037e3add294885e7a09ff4d600df',
      'qualification_profile_source_drift',
    );
    return INTERNAL7_QUALIFICATION_SCOPE;
  }
  if (version === 'v0.2.0-internal.20') {
    requireThat(
      identity.sourceCommit === 'a6fe526feb467edcad0c5cdea8f5b6109bbf92eb' &&
        identity.sourceTree === '19e155767065255577dc5e1045f8e4050f105306',
      'qualification_profile_source_drift',
    );
    return INTERNAL7_QUALIFICATION_SCOPE;
  }
  if (version === 'v0.2.0-internal.19') {
    requireThat(
      identity.sourceCommit === 'c7eb5f0df1d8438bf69b84b3b2418d56387cfe02' &&
        identity.sourceTree === '4e82565429a9ce5e8edd1a9fd38e958a3a7c3a7c',
      'qualification_profile_source_drift',
    );
    return INTERNAL7_QUALIFICATION_SCOPE;
  }
  if (version === 'v0.2.0-internal.18') {
    requireThat(
      identity.sourceCommit === '43c59d103bbfd301802bd83710147ac3e0c48579' &&
        identity.sourceTree === 'baaa742beac207cd9801b5a59ceed9fa74842a3d',
      'qualification_profile_source_drift',
    );
    return INTERNAL7_QUALIFICATION_SCOPE;
  }
  if (version === 'v0.2.0-internal.17') {
    requireThat(
      identity.sourceCommit === '676f24ad1f0cc1bc8445d92f0c51c0d5ed5943ac' &&
        identity.sourceTree === 'ac1c05fd29a33abb8a64006042cb30cd7c50346c',
      'qualification_profile_source_drift',
    );
    return INTERNAL7_QUALIFICATION_SCOPE;
  }
  if (version === 'v0.2.0-internal.16') {
    requireThat(
      identity.sourceCommit === 'ffeb67a95b034f1a5ed1e6413b260eba67b74118' &&
        identity.sourceTree === 'bc7c53bd58b16513239da382d8a2457ef7d6c61a',
      'qualification_profile_source_drift',
    );
    return INTERNAL7_QUALIFICATION_SCOPE;
  }
  if (version === 'v0.2.0-internal.15') {
    requireThat(
      identity.sourceCommit === 'f1cd648fe2716d0035deabec1c7a2c731868823a' &&
        identity.sourceTree === 'd1226b556c23f09df763d1a9afd9d6305a55c550',
      'qualification_profile_source_drift',
    );
    return INTERNAL7_QUALIFICATION_SCOPE;
  }
  if (version === 'v0.2.0-internal.14') {
    requireThat(
      identity.sourceCommit === '9f691423c0aa39dad0a0887cca32502c53d2286f' &&
        identity.sourceTree === '961ae9a31f44065abb0a694b108e23ad200481ae',
      'qualification_profile_source_drift',
    );
    return INTERNAL7_QUALIFICATION_SCOPE;
  }
  if (version === 'v0.2.0-internal.13') {
    requireThat(
      identity.sourceCommit === '410a6d136006373db8e824efcff2c690fbe70f59' &&
        identity.sourceTree === '71e4e1f3236c76860b2514da7bdcb85b1e110e2c',
      'qualification_profile_source_drift',
    );
    return INTERNAL7_QUALIFICATION_SCOPE;
  }
  if (version === 'v0.2.0-internal.12') {
    requireThat(
      identity.sourceCommit === '610a835ab6a6037cc7a90e7814c6735fa20b4d3d' &&
        identity.sourceTree === 'dbd78b2f1f3410323962406d34af478e3181f1c2',
      'qualification_profile_source_drift',
    );
    return INTERNAL7_QUALIFICATION_SCOPE;
  }
  if (version === 'v0.2.0-internal.11') {
    requireThat(
      identity.sourceCommit === 'a571b19136d2c9e2656f13e8014abb2c21e8d896' &&
        identity.sourceTree === '51de0855534f66fe9b75bbf1cc599e3d237865ef',
      'qualification_profile_source_drift',
    );
    return INTERNAL7_QUALIFICATION_SCOPE;
  }
  if (version === 'v0.2.0-internal.10') {
    requireThat(
      identity.sourceCommit === '2b8ffe4b562626ac33c7856d4db9177d3331a4e9' &&
        identity.sourceTree === '36e57ce5daba5e8bd0d65ec8cd64ba18cb0e4cd9',
      'qualification_profile_source_drift',
    );
    return INTERNAL7_QUALIFICATION_SCOPE;
  }
  if (version === 'v0.2.0-internal.9') {
    requireThat(
      identity.sourceCommit === 'e3e3848919cd71950e0f89957c8c62141bbc2dac' &&
        identity.sourceTree === '0d819751f57b1fd43522296aa0b43cffbf5d0275',
      'qualification_profile_source_drift',
    );
    return INTERNAL7_QUALIFICATION_SCOPE;
  }
  if (version === 'v0.2.0-internal.8') {
    requireThat(
      identity.sourceCommit === '0bb49f87b3dd2b342782ff64c58235e3c6bef3bb' &&
        identity.sourceTree === '5d6891c665bb8d0e7680482eb696be3902f25bfc',
      'qualification_profile_source_drift',
    );
    return INTERNAL7_QUALIFICATION_SCOPE;
  }
  if (version === 'v0.2.0-internal.7') {
    requireThat(
      identity.sourceCommit === 'e8360e6297b354511cb7546ae40239837b9efe47' &&
        identity.sourceTree === '37b8a09f17076799ceb1e6a550e57833921630ba',
      'qualification_profile_source_drift',
    );
    return INTERNAL7_QUALIFICATION_SCOPE;
  }
  if (version === 'v0.2.0-internal.6') {
    requireThat(
      identity.sourceCommit === 'a2ad69aaa8a378f9409663182d3c90b6be63eba0' &&
        identity.sourceTree === 'd5931015453614c589d3dd68b67100639a74901c',
      'qualification_profile_source_drift',
    );
    return INTERNAL5_QUALIFICATION_SCOPE;
  }
  if (!['v0.2.0-internal.3', 'v0.2.0-internal.4', 'v0.2.0-internal.5'].includes(version))
    return QUALIFICATION_SCOPE;
  const [sourceCommit, sourceTree] =
    version === 'v0.2.0-internal.5'
      ? ['9ef8269297c7eaa80597a6e3af506a6ae2dcb6cc', '6dde9ec72c61c5005be75aab79fb170367711e48']
      : ['ed099eb05e67397dd3364de478ee8dc1e6ee5ad3', 'c2a1324fa73006ec3741cffc7ffd54b43a194018'];
  requireThat(
    identity.sourceCommit === sourceCommit && identity.sourceTree === sourceTree,
    'qualification_profile_source_drift',
  );
  return INTERNAL5_QUALIFICATION_SCOPE;
}
export function exact(value, names, code = 'finalization_shape_invalid') {
  requireThat(
    value &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      Object.keys(value).sort().join('|') === [...names].sort().join('|'),
    code,
  );
}
function same(a, b) {
  return canonicalJson(a) === canonicalJson(b);
}
function positive(value, cap) {
  return Number.isSafeInteger(value) && value > 0 && value <= cap;
}
export function checkId(value) {
  return typeof value === 'string' && /^[a-z][a-z0-9-]{0,63}$/.test(value);
}
function digest(bytes, expected, cap) {
  requireThat(
    Buffer.isBuffer(bytes) &&
      bytes.length > 0 &&
      bytes.length <= cap &&
      hex(expected, 64) &&
      sha256(bytes) === expected,
    'finalization_digest_mismatch',
  );
}
export function parseFinalizationRequest(bytes) {
  const r = parseCanonical(bytes, PAIR_LIMITS.request);
  exact(r, [
    'candidateSha256',
    'workflowCommit',
    'actionCommit',
    'bindingPr',
    'payloadId',
    'payloadSha256',
    'metadataId',
    'metadataSha256',
    'provenanceId',
    'provenanceSha256',
  ]);
  requireThat(
    hex(r.workflowCommit, 40) && hex(r.actionCommit, 40) && r.workflowCommit !== r.actionCommit,
    'finalization_revision_invalid',
  );
  for (const key of ['candidateSha256', 'payloadSha256', 'metadataSha256', 'provenanceSha256'])
    requireThat(hex(r[key], 64), 'finalization_digest_invalid');
  for (const key of ['bindingPr', 'payloadId', 'metadataId', 'provenanceId'])
    requireThat(
      typeof r[key] === 'string' && decimal(r[key]) === r[key],
      'finalization_id_invalid',
    );
  requireThat(
    new Set([r.payloadId, r.metadataId, r.provenanceId]).size === 3,
    'finalization_artifact_alias',
  );
  return r;
}
export function validateRuntimePolicy(policy) {
  exact(policy, ['version', 'url', 'sha512', 'archiveBytes']);
  requireThat(
    typeof policy.version === 'string' &&
      /^10\.0\.(0|[1-9][0-9]{0,3})$/.test(policy.version) &&
      Number(policy.version.split('.')[2]) >= 9 &&
      policy.url ===
        `https://builds.dotnet.microsoft.com/dotnet/Runtime/${policy.version}/dotnet-runtime-${policy.version}-linux-x64.tar.gz` &&
      hex(policy.sha512, 128) &&
      positive(policy.archiveBytes, 64 * 1024 * 1024),
    'finalization_runtime_policy_invalid',
  );
  return policy;
}
export function validatePair(pair) {
  exact(pair, [
    'formatVersion',
    'kind',
    'repository',
    'qualification',
    'payload',
    'producer',
    'storage',
    'provenance',
    'action',
  ]);
  requireThat(
    pair.formatVersion === 1 &&
      pair.kind === 'r7-finalized-pair' &&
      pair.repository === REPOSITORY &&
      same(pair.qualification, {
        state: 'unqualified',
        ...qualificationScopeFor(pair.payload?.identity),
      }),
    'finalization_pair_invalid',
  );
  validateProducer(pair.producer);
  const p = pair.payload;
  exact(p, [
    'identity',
    'archiveName',
    'archiveSize',
    'archiveSha256',
    'candidateSha256',
    'proposedMapSha256',
    'inventorySha256',
    'buildInputsSha256',
  ]);
  exact(p.identity, [
    'releaseVersion',
    'platform',
    'sourceCommit',
    'sourceTree',
    'buildId',
    'informationalVersion',
  ]);
  const i = p.identity;
  validateReleaseVersion(i.releaseVersion);
  requireThat(
    i.platform === 'linux-x64' &&
      hex(i.sourceCommit, 40) &&
      hex(i.sourceTree, 40) &&
      hex(i.buildId, 64) &&
      i.informationalVersion === `${i.releaseVersion}+build.${i.buildId}` &&
      p.archiveName === managedArchiveName(i.releaseVersion) &&
      positive(p.archiveSize, MANAGED_LIMITS.archive),
    'finalization_payload_invalid',
  );
  for (const k of [
    'archiveSha256',
    'candidateSha256',
    'proposedMapSha256',
    'inventorySha256',
    'buildInputsSha256',
  ])
    requireThat(hex(p[k], 64), 'finalization_payload_invalid');
  exact(pair.storage, ['payload', 'metadata', 'provenance']);
  for (const role of ['payload', 'metadata', 'provenance'])
    validateStorage(pair.storage[role], pair.producer, role);
  requireThat(
    new Set(Object.values(pair.storage).map((x) => x.artifactId)).size === 3,
    'finalization_artifact_alias',
  );
  exact(pair.provenance, ['bundleSha256', 'signer', 'predicateType', 'verifier']);
  requireThat(
    hex(pair.provenance.bundleSha256, 64) &&
      pair.provenance.signer === SIGNER &&
      pair.provenance.predicateType === PREDICATE_TYPE &&
      pair.provenance.verifier === `gh-${GH_VERSION}`,
    'finalization_provenance_invalid',
  );
  const a = pair.action;
  exact(a, [
    'commit',
    'tree',
    'bindingPr',
    'assets',
    'assetsSha256',
    'runtime',
    'runtimePolicySha256',
  ]);
  requireThat(
    hex(a.commit, 40) &&
      hex(a.tree, 40) &&
      a.commit !== i.sourceCommit &&
      a.commit !== pair.producer.workflowCommit &&
      typeof a.bindingPr === 'string' &&
      decimal(a.bindingPr) === a.bindingPr &&
      Array.isArray(a.assets) &&
      a.assets.length === ACTION_ASSETS.length,
    'finalization_action_invalid',
  );
  a.assets.forEach((asset, n) => {
    exact(asset, ['path', 'mode', 'size', 'sha256', 'gitBlobSha']);
    requireThat(
      asset.path === ACTION_ASSETS[n][0] &&
        asset.mode === '100644' &&
        positive(asset.size, ACTION_ASSETS[n][1]) &&
        hex(asset.sha256, 64) &&
        hex(asset.gitBlobSha, 40),
      'finalization_action_invalid',
    );
  });
  requireThat(
    a.assets[1].sha256 === p.proposedMapSha256 &&
      sha256(canonicalJson(a.assets)) === a.assetsSha256,
    'finalization_asset_digest_mismatch',
  );
  exact(a.runtime, ['policy', 'sourceSha256']);
  validateRuntimePolicy(a.runtime.policy);
  requireThat(
    hex(a.runtime.sourceSha256, 64) && sha256(canonicalJson(a.runtime)) === a.runtimePolicySha256,
    'finalization_runtime_policy_invalid',
  );
  return pair;
}
export function parseFinalizedPair(bytes, expectedSha256) {
  digest(bytes, expectedSha256, PAIR_LIMITS.pair);
  return validatePair(parseCanonical(bytes, PAIR_LIMITS.pair));
}
export function qualificationBindings(pair) {
  validatePair(pair);
  return {
    sourceCommit: pair.payload.identity.sourceCommit,
    sourceTree: pair.payload.identity.sourceTree,
    workflowCommit: pair.producer.workflowCommit,
    actionCommit: pair.action.commit,
    archiveSha256: pair.payload.archiveSha256,
    candidateSha256: pair.payload.candidateSha256,
    mapSha256: pair.payload.proposedMapSha256,
    inventorySha256: pair.payload.inventorySha256,
    buildInputsSha256: pair.payload.buildInputsSha256,
    provenanceBundleSha256: pair.provenance.bundleSha256,
    assetsSha256: pair.action.assetsSha256,
    runtimePolicySha256: pair.action.runtimePolicySha256,
  };
}
export function parseExpectedChecks(bytes, scope = QUALIFICATION_SCOPE) {
  const manifest = parseCanonical(bytes, PAIR_LIMITS.expectedChecks);
  exact(manifest, ['formatVersion', 'kind', 'scope', 'checks']);
  requireThat(
    manifest.formatVersion === 1 &&
      manifest.kind === 'r7-qualification-checks' &&
      same(manifest.scope, scope) &&
      Array.isArray(manifest.checks) &&
      manifest.checks.length >= CHECK_GROUPS.length &&
      manifest.checks.length <= PAIR_LIMITS.cases,
    'qualification_checks_invalid',
  );
  manifest.checks.forEach((check, index) => {
    exact(check, ['id', 'group']);
    requireThat(
      checkId(check.id) &&
        CHECK_GROUPS.includes(check.group) &&
        (index === 0 || manifest.checks[index - 1].id < check.id),
      'qualification_checks_invalid',
    );
  });
  requireThat(
    CHECK_GROUPS.every((group) => manifest.checks.some((check) => check.group === group)),
    'qualification_scope_incomplete',
  );
  return manifest;
}

// Read the original Actions ZIP, never a caller-supplied extraction directory.
// This deliberately admits only bounded ZIP32 stored/deflate members produced
// by the maintained Actions uploader. Nothing is extracted or executed.
export function inspectQualificationArchive(bytes, expectedSha256) {
  digest(bytes, expectedSha256, PAIR_LIMITS.qualificationArtifact);
  const denied = 'qualification_archive_invalid';
  const range = (start, length, end = bytes.length) =>
    Number.isSafeInteger(start) &&
    Number.isSafeInteger(length) &&
    start >= 0 &&
    length >= 0 &&
    start + length <= end;
  requireThat(bytes.length >= 22, denied);
  const end = bytes.length - 22;
  requireThat(bytes.readUInt32LE(end) === 0x06054b50, denied);
  const count = bytes.readUInt16LE(end + 10);
  const centralSize = bytes.readUInt32LE(end + 12);
  const centralStart = bytes.readUInt32LE(end + 16);
  requireThat(
    bytes.readUInt16LE(end + 4) === 0 &&
      bytes.readUInt16LE(end + 6) === 0 &&
      bytes.readUInt16LE(end + 8) === count &&
      bytes.readUInt16LE(end + 20) === 0 &&
      count >= 2 &&
      count <= PAIR_LIMITS.cases + 3 &&
      centralStart + centralSize === end,
    denied,
  );
  const entries = [],
    names = new Set();
  let cursor = centralStart;
  for (let n = 0; n < count; n++) {
    requireThat(range(cursor, 46, end) && bytes.readUInt32LE(cursor) === 0x02014b50, denied);
    const nameLength = bytes.readUInt16LE(cursor + 28);
    const length = 46 + nameLength;
    requireThat(
      range(cursor, length, end) &&
        bytes.readUInt16LE(cursor + 30) === 0 && // no extra fields / ZIP64
        bytes.readUInt16LE(cursor + 32) === 0 &&
        bytes.readUInt16LE(cursor + 34) === 0,
      denied,
    );
    const nameBytes = bytes.subarray(cursor + 46, cursor + length);
    const name = nameBytes.toString('utf8');
    const directory = name === 'evidence/';
    const evidenceId = /^evidence\/([a-z][a-z0-9-]{0,63})\.json$/.exec(name)?.[1];
    requireThat(
      nameBytes.equals(Buffer.from(name)) &&
        !names.has(name) &&
        (directory || name === 'receipt.json' || name === 'case-results.json' || evidenceId),
      'qualification_artifact_inventory_invalid',
    );
    names.add(name);
    const flags = bytes.readUInt16LE(cursor + 8);
    const method = bytes.readUInt16LE(cursor + 10);
    const version = bytes.readUInt16LE(cursor + 6);
    const attributes = bytes.readUInt32LE(cursor + 38);
    const mode = attributes >>> 16;
    const type = mode & 0o170000;
    const size = bytes.readUInt32LE(cursor + 24);
    const cap = directory
      ? 0
      : name === 'receipt.json'
        ? PAIR_LIMITS.receipt
        : name === 'case-results.json'
          ? PAIR_LIMITS.results
          : PAIR_LIMITS.evidence;
    requireThat(
      (version === 10 || version === 20) &&
        (flags & ~0x808) === 0 &&
        (method === 0 || method === 8) &&
        (mode === 0 || type === (directory ? 0o040000 : 0o100000)) &&
        (directory || ((mode & 0o111) === 0 && (attributes & 0x10) === 0)) &&
        size <= cap &&
        (directory || size > 0),
      denied,
    );
    entries.push({
      name,
      directory,
      flags,
      method,
      version,
      size,
      cap,
      crc: bytes.readUInt32LE(cursor + 16),
      compressed: bytes.readUInt32LE(cursor + 20),
      offset: bytes.readUInt32LE(cursor + 42),
    });
    cursor += length;
  }
  requireThat(
    cursor === end && names.has('receipt.json') && names.has('case-results.json'),
    denied,
  );
  entries.sort((a, b) => a.offset - b.offset);
  let localEnd = 0,
    total = 0;
  const members = new Map();
  for (let n = 0; n < entries.length; n++) {
    const e = entries[n],
      offset = e.offset;
    const next = entries[n + 1]?.offset ?? centralStart;
    requireThat(
      offset === localEnd &&
        range(offset, 30, next) &&
        bytes.readUInt32LE(offset) === 0x04034b50 &&
        bytes.readUInt16LE(offset + 4) === e.version &&
        bytes.readUInt16LE(offset + 6) === e.flags &&
        bytes.readUInt16LE(offset + 8) === e.method &&
        bytes.readUInt16LE(offset + 28) === 0,
      denied,
    );
    const nameLength = bytes.readUInt16LE(offset + 26);
    const dataStart = offset + 30 + nameLength;
    const dataEnd = dataStart + e.compressed;
    requireThat(
      range(offset + 30, nameLength, next) &&
        bytes.subarray(offset + 30, dataStart).equals(Buffer.from(e.name)) &&
        range(dataStart, e.compressed, next),
      denied,
    );
    const values = [e.crc, e.compressed, e.size];
    if ((e.flags & 8) !== 0) {
      const length = next - dataEnd;
      const signed = length === 16 && bytes.readUInt32LE(dataEnd) === 0x08074b50;
      requireThat(signed || length === 12, denied);
      for (let k = 0; k < 3; k++) {
        const localValue = bytes.readUInt32LE(offset + 14 + k * 4);
        requireThat(
          (localValue === 0 || localValue === values[k]) &&
            bytes.readUInt32LE(dataEnd + (signed ? 4 : 0) + k * 4) === values[k],
          denied,
        );
      }
    } else {
      requireThat(
        dataEnd === next &&
          values.every((value, k) => bytes.readUInt32LE(offset + 14 + k * 4) === value),
        denied,
      );
    }
    const compressed = bytes.subarray(dataStart, dataEnd);
    let output;
    if (e.method === 0) output = compressed;
    else {
      const inflated = inflateRawSync(compressed, {
        maxOutputLength: Math.max(1, e.cap),
        info: true,
      });
      requireThat(inflated.engine.bytesWritten === compressed.length, denied);
      output = inflated.buffer;
    }
    total += output.length;
    requireThat(
      output.length === e.size &&
        crc32(output) === e.crc &&
        total <=
          PAIR_LIMITS.receipt + PAIR_LIMITS.results + PAIR_LIMITS.cases * PAIR_LIMITS.evidence,
      denied,
    );
    if (!e.directory) members.set(e.name, output);
    localEnd = next;
  }
  const evidence = new Map(
    [...members]
      .filter(([name]) => name.startsWith('evidence/'))
      .map(([name, value]) => [name.slice(9, -5), value]),
  );
  return {
    receiptBytes: members.get('receipt.json'),
    resultBytes: members.get('case-results.json'),
    evidence,
  };
}

// Content inspection alone never yields operational qualification. The caller
// must separately authenticate Q/run/attempt and the exact retained artifact.
export function inspectQualificationContent({
  pairBytes,
  pairSha256,
  receiptBytes,
  receiptSha256,
  expectedChecksBytes,
  resultBytes,
  evidence,
}) {
  const pair = parseFinalizedPair(pairBytes, pairSha256);
  const scope = qualificationScopeFor(pair.payload.identity);
  digest(receiptBytes, receiptSha256, PAIR_LIMITS.receipt);
  const receipt = parseCanonical(receiptBytes, PAIR_LIMITS.receipt);
  exact(receipt, [
    'formatVersion',
    'kind',
    'pairSha256',
    'bindings',
    'scope',
    'executionKind',
    'producer',
    'expectedChecksSha256',
    'caseResultsSha256',
    'checkCount',
    'result',
    'refusalReason',
  ]);
  requireThat(
    receipt.formatVersion === 1 &&
      receipt.kind === 'r7-qualification-receipt' &&
      receipt.pairSha256 === pairSha256 &&
      same(receipt.bindings, qualificationBindings(pair)) &&
      same(receipt.scope, scope) &&
      ['synthetic', 'original-candidate'].includes(receipt.executionKind),
    'qualification_receipt_identity_drift',
  );
  validateQualificationProducer(receipt.producer);
  const expected = parseExpectedChecks(expectedChecksBytes, scope);
  requireThat(
    sha256(expectedChecksBytes) === receipt.expectedChecksSha256 &&
      receipt.checkCount === expected.checks.length,
    'qualification_expected_checks_drift',
  );
  digest(resultBytes, receipt.caseResultsSha256, PAIR_LIMITS.results);
  const results = parseCanonical(resultBytes, PAIR_LIMITS.results);
  exact(results, [
    'formatVersion',
    'kind',
    'pairSha256',
    'scope',
    'expectedChecksSha256',
    'checks',
  ]);
  requireThat(
    results.formatVersion === 1 &&
      results.kind === 'r7-qualification-case-results' &&
      results.pairSha256 === pairSha256 &&
      same(results.scope, scope) &&
      results.expectedChecksSha256 === receipt.expectedChecksSha256 &&
      Array.isArray(results.checks) &&
      results.checks.length === expected.checks.length &&
      evidence instanceof Map,
    'qualification_results_invalid',
  );
  let performed = 0;
  results.checks.forEach((result, index) => {
    exact(result, ['id', 'group', 'status', 'evidenceSha256']);
    const check = expected.checks[index];
    requireThat(
      result.id === check.id &&
        result.group === check.group &&
        ['pass', 'refused', 'not-run'].includes(result.status),
      'qualification_case_coverage_invalid',
    );
    if (result.status === 'not-run') {
      requireThat(
        result.evidenceSha256 === null && !evidence.has(result.id),
        'qualification_evidence_invalid',
      );
      return;
    }
    const bytes = evidence.get(result.id);
    digest(bytes, result.evidenceSha256, PAIR_LIMITS.evidence);
    const record = parseCanonical(bytes, PAIR_LIMITS.evidence);
    exact(record, [
      'formatVersion',
      'kind',
      'checkId',
      'group',
      'pairSha256',
      'outcome',
      'observationSha256',
    ]);
    requireThat(
      record.formatVersion === 1 &&
        record.kind === 'r7-qualification-case-evidence' &&
        record.checkId === result.id &&
        record.group === result.group &&
        record.pairSha256 === pairSha256 &&
        record.outcome === result.status &&
        hex(record.observationSha256, 64),
      'qualification_evidence_invalid',
    );
    performed++;
  });
  requireThat(evidence.size === performed, 'qualification_evidence_inventory_invalid');
  const passed = results.checks.every((check) => check.status === 'pass');
  const reasons = [
    'check-refused',
    'not-run',
    'cancelled',
    'capacity-refused',
    'identity-refused',
    'confinement-refused',
    'runtime-refused',
  ];
  requireThat(
    (receipt.result === 'pass' && passed && receipt.refusalReason === null) ||
      (receipt.result === 'refusal' && !passed && reasons.includes(receipt.refusalReason)),
    'qualification_outcome_invalid',
  );
  return { contentVerified: true, operationallyQualified: false, receipt, pair };
}
