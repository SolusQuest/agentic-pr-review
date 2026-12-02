import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const directory = 'runtime/tests/SolusEvaluationFixture/';
const originalDigest = 'd4c090fdc10e94c330ebe9b47a6b4c0c1db31f47a787010fc4b9c6761d26f041';
const baselineDigest = '1c7a22573326b2378de4325d266b1e0a472767f8dba182ef4fbda06cd646af73';
const protocolDigest = '57cc345395f40d923704fbff6194d822a889fde4299e25bc87fd023cf71a6458';
const successorDigest = '0195ffc9a35483704c5725000a3ae36174e2ea402564d0646982f2c1a8ff6236';
const r7Digest = '0dac754455112995a2a0ce8eb41806edea708844e43d4cd8c06fc5b50c0a8a3b';
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const identity = (row) => row.source + ':' + row.method;
function read(repository, relative) {
  assert.ok(
    typeof relative === 'string' && relative.startsWith('runtime/') && !relative.includes('..'),
  );
  const path = join(repository, relative);
  const info = lstatSync(path);
  assert.ok(
    info.isFile() && !info.isSymbolicLink() && info.size > 0 && info.size <= 4194304,
    relative,
  );
  return readFileSync(path);
}
function pinned(repository, relative, digest) {
  const bytes = read(repository, relative);
  assert.equal(sha(bytes), digest, 'source identity: ' + relative);
  return bytes;
}
function attributed(bytes) {
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  const names = [];
  let previous = 0;
  for (const match of text.matchAll(
    /public\s+(?:async\s+)?(?:Task(?:<[^>]+>)?|void)\s+(\w+)\(/gu,
  )) {
    if (/^\s*\[(Fact|Theory)(?:\(|\])/mu.test(text.slice(previous, match.index)))
      names.push(match[1]);
    previous = match.index + match[0].length;
  }
  return names;
}
function verifyBody(repository, row) {
  const bytes = pinned(repository, row.source, row.source_sha256);
  const start = row.utf8_start,
    length = row.utf8_length;
  assert.ok(
    Number.isSafeInteger(start) &&
      start >= 0 &&
      Number.isSafeInteger(length) &&
      length > 0 &&
      start + length <= bytes.length,
  );
  const body = bytes.subarray(start, start + length);
  assert.equal(sha(body), row.body_sha256, identity(row));
  assert.match(body.toString('utf8'), new RegExp('\\b' + row.method + '\\s*\\('));
  return body.toString('utf8');
}

// T1 isolates the historical six-operation fixture without rewriting R7's
// frozen record or claiming that its original execution qualified new bytes.
// Fixture wiring changes and the linked old store succeed the framework
// closure. Profile, entry and inventory consumers have explicit successors too;
// native Agent assertion bodies and all frozen records stay unchanged.
const cr2FixtureSources = [
  [
    'runtime/scripts/verify-r5-evaluation.sh',
    '72cb7cadd464f4e237683664667371d4e2b254d5eb34a618397e3bdfe5b52585',
    'bc4a07475967b63fa08cbbf5da430ab9daf008c61f759c872eef21d7d0d8dcde',
  ],
  [
    'runtime/tests/ActionHostVerifierFixture/FrameworkSupervisor.cs',
    '5668fd6191c3543a0ede1d6a33727cc7eb881e0216f10c2515b668ccbda3d634',
    'd1c39c27af534564c776505a6712aef739f0a0cf84b4d6e507653ebad436e83f',
  ],
  [
    'runtime/scripts/verify-r4-trusted-proof-payload-v2.sh',
    'ee6adc210c7ef881c23a179342ad381566eeb84ab93a8593a45a39ceaff00380',
    'b092da6a1bc9f79aeceae0ae933de178a5c674039c4a13d74ba9c62a61c3c161',
  ],
  [
    'runtime/tests/ActionHostTrustedProofPayload/TrustedProofPayloadComposition.cs',
    'e776bb6792bac98eb2d623302c28234627b6a5e77ca021c13486fffb9f98d3e6',
    '85ac2893fb1241d869d1282069c04c63b62c643cbb0aaec08ecd3863fd3534b2',
  ],
  [
    'runtime/tests/AgenticPrReview.Runtime.Tests/Host/Action/TrustedProof/TrustedProofArchitectureTests.cs',
    '27ad71c2678f88bddc4252c3df452e68b11d03073202da9af7b7dba863d1609a',
    'd16136ce7a36d70b139e7c9888937ab3855e75e45f5f79622358c86e1c259fda',
  ],
  [
    'runtime/tests/ActionHostVerifierFixture/ManagedArchitectureAudit.cs',
    'c15ecc55d14dbf8a72597fb2fd551468bf90436f03a005b0f26e6d9d867d220b',
    '044c7f3320ea635aa18648986fa31185832459886ad15e14cb23673b33f9eccb',
  ],
  [
    'runtime/tests/ActionHostTrustedProofVerifier/AgenticPrReview.Runtime.ActionHostTrustedProofVerifier.csproj',
    '31e198b4627159c204edc45bc8ca61bd25e86444e9fe40b98167c913e4b89a0e',
    '539211473cebb1f5dc7e4f4e07d724da2761897b104fb0a6eaa51f167996b597',
  ],
  [
    'runtime/tests/ActionHostVerifierFixture/AgenticPrReview.Runtime.ActionHostVerifierFixture.csproj',
    '3bd689decb568016e169703386fdfcff97cb0e2628f5e922ea775dcce8872125',
    'aa393d07dff561a2210c0e86beb1010ff9ded961e03aa1611a91b312a734589f',
  ],
  [
    'runtime/tests/ActionHostVerifierFixture/FrameworkStateDependencies.cs',
    'a1541729c4d2730ccb84407e45bc9afa7f75247675c419b5242782f11bb9bc2e',
    '6ef163fb16d4d7bb0f38a01372cab52f2be18833e18cd7b19e3085fac09a1c0b',
  ],
];
export const cr2FixtureLinkedSource =
  'runtime/tests/SharedHostPorts/HistoricalFixtureArtifactBridgeStore.cs';
const cr2FixtureLinkedDigest = '8d042088c73612439c01cd9e5b3ad045956d198fbadfb0c836c193195c033eb6';
export const cr2FixtureLinkedSources = [
  [cr2FixtureLinkedSource, cr2FixtureLinkedDigest],
  [
    'runtime/tests/SharedHostPorts/HistoricalArtifactBridgeContracts.cs',
    'fc47ef0f1bcde314c073aa3586c2196e41c4352febc0e44ffd88b873d1c8ed8d',
  ],
  [
    'runtime/tests/SharedHostPorts/HistoricalArtifactBridgeJsonContext.cs',
    '0ad1aa1e4349e8c9fb16d61d7975c8d9145631743c278863722477053167abb0',
  ],
  [
    'runtime/tests/SharedHostPorts/HistoricalPrivateArtifactBridgeClient.cs',
    '76be4e19ae01d310abab2d7fc9aa2d90df4fd70ad410534ba4b46f60cee24490',
  ],
];
// Failure-only build diagnostics extend the script closure, not the framework
// execution commitment or any immutable R7 record.
export const cr2BuildDiagnosticSources = [
  [
    'runtime/scripts/r5-build-diagnostics.mjs',
    'eaf8ed4c50500ae6ee683309f4786b4c09f41611209251eb8bd20e1d1c741ebc',
  ],
];
// V1's read-only archive observer is not linked into the historical framework
// executable. Keep its exact current closure separate from that execution claim.
export const cr2QualificationSources = [
  [
    'runtime/tests/SolusProductionCutoverFixture/Program.cs',
    '0612e9f3f7df6ac96c55f9dd5659b6270e80bfbfe4dfe737add49816f068dab8',
  ],
  [
    'runtime/tests/SolusProductionCutoverFixture/TransactionInventoryProof.cs',
    '544955fbab3c2dfcb1f4b60a5003ebb0d830bdf70347f63a3551d89280bfd4e5',
  ],
];
const qualificationProgram = cr2QualificationSources[0][0];
const qualificationOriginal = 'f065c8bdd8d33b44a954dccdf17b67b18d33e1ad5a2852151a180f7135301687';
const qualificationDispatch = Buffer.from(
  '            if (args is ["transaction-inventory", var transactionInventory]) return await TransactionInventoryProof.RunAsync(transactionInventory);\n',
);
export function verifyV1QualificationOwner(bytes, row) {
  assert.equal(row.source, qualificationProgram);
  assert.equal(row.source_sha256, qualificationOriginal);
  const owners = {
    Main: [677, 10101, 'f0d292216ad72236f90962689c7995c8376967a56c9a81d371e53ef719c1ed0f'],
    RequireEncryptedState: [
      12068,
      942,
      'eaa880bd4c39b33c3c924301c88c9f287f308a5b4131a6a627a4cb62d10365b3',
    ],
  };
  assert.ok(Object.hasOwn(owners, row.method), 'closed V1 predecessor owner');
  assert.deepEqual([row.utf8_start, row.utf8_length, row.body_sha256], owners[row.method]);
  if (row.original_body_sha256 !== undefined)
    assert.equal(row.original_body_sha256, row.body_sha256);
  const insertion = bytes.indexOf(qualificationDispatch);
  assert.ok(
    insertion >= 0 && bytes.indexOf(qualificationDispatch, insertion + 1) < 0,
    'exact single V1 dispatch',
  );
  const original = Buffer.concat([
    bytes.subarray(0, insertion),
    bytes.subarray(insertion + qualificationDispatch.length),
  ]);
  assert.equal(sha(original), qualificationOriginal, 'complete V1 predecessor source');
  const start = row.utf8_start,
    length = row.utf8_length;
  assert.equal(
    sha(original.subarray(start, start + length)),
    row.body_sha256,
    'original V1 owner body',
  );
  const inside = insertion >= start && insertion < start + length;
  const currentStart = start + (insertion < start ? qualificationDispatch.length : 0);
  const currentLength = length + (inside ? qualificationDispatch.length : 0);
  const body = bytes.subarray(currentStart, currentStart + currentLength);
  return {
    row: {
      ...row,
      source_sha256: sha(bytes),
      utf8_start: currentStart,
      utf8_length: currentLength,
      body_sha256: sha(body),
    },
    body: body.toString('utf8'),
    changed: inside,
    preservedOriginal: true,
  };
}
function applyCr2FixtureSuccessor(record) {
  for (const [path, original, current] of cr2FixtureSources) {
    const source = record.current_sources.find((row) => row.path === path);
    assert.equal(source.sha256, original, path);
    source.sha256 = current;
    for (const row of record.source_rollforwards.filter((row) => row.path === path)) {
      assert.equal(row.current_sha256, original, path);
      row.current_sha256 = current;
    }
    const framework = record.framework_successor.sources.find((row) => row.path === path);
    if (framework) {
      assert.equal(framework.current_sha256, original, path);
      framework.current_sha256 = current;
    }
  }
  for (const [path, digest] of cr2BuildDiagnosticSources)
    record.current_sources.push({ path, sha256: digest });
  for (const [path, digest] of cr2QualificationSources)
    record.current_sources.push({ path, sha256: digest });
  record.source_rollforwards.push({
    path: qualificationProgram,
    original_sha256: qualificationOriginal,
    current_sha256: cr2QualificationSources[0][1],
  });
  const framework = record.framework_successor;
  for (const [path, digest] of cr2FixtureLinkedSources) {
    record.current_sources.push({ path, sha256: digest });
    framework.linked_sources.push(path);
    framework.sources.push({ path, current_sha256: digest });
  }
  framework.linked_sources.sort();
  framework.sources.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  framework.current_digest = sha(
    framework.sources.map((row) => row.path + '\0' + row.current_sha256 + '\n').join(''),
  );
}

// H1 adds only the two exact embedded workflow resources to this project.
// Preserve the frozen R7 source record and give its current consumer an exact
// successor; this is source closure, never managed execution qualification.
function applyH1WorkflowResourceSuccessor(record) {
  const path = 'runtime/src/AgenticPrReview.Runtime/AgenticPrReview.Runtime.csproj';
  const original = '4b10b727c4218a182b7b84814eb0920b9911c0a16f33f7f45587f570823f134d';
  const current = '37d9b7bac5e502146aafeaee4b67cede6cacacb5a3fc23a36b9e0ff97e01b7b6';
  const source = record.current_sources.find((row) => row.path === path);
  assert.equal(source.sha256, original, path);
  source.sha256 = current;
  record.source_rollforwards.push({ path, original_sha256: original, current_sha256: current });
}

// Current package adoption succeeds only the exact project identity. Keep the
// frozen R7 record and original H1 resource successor; neither qualifies .5 execution.
function applySolus5ProjectSuccessor(record) {
  const path = 'runtime/src/AgenticPrReview.Runtime/AgenticPrReview.Runtime.csproj';
  const previous = '37d9b7bac5e502146aafeaee4b67cede6cacacb5a3fc23a36b9e0ff97e01b7b6';
  const current = '1dbd29e577b65524b5a006d812769d7b2544bde6057c80c420ca746330436dc4';
  const source = record.current_sources.find((row) => row.path === path);
  assert.equal(source.sha256, previous, path);
  source.sha256 = current;
  for (const row of record.source_rollforwards.filter((row) => row.path === path)) {
    assert.equal(row.current_sha256, previous, path);
    row.current_sha256 = current;
  }
  record.source_rollforwards.push({ path, original_sha256: previous, current_sha256: current });
}

// Bind the exact selected .6 project while preserving the prior package successor.
function applySelectedSolusProjectSuccessor(record, previous, current) {
  const path = 'runtime/src/AgenticPrReview.Runtime/AgenticPrReview.Runtime.csproj';
  const source = record.current_sources.find((row) => row.path === path);
  assert.equal(source.sha256, previous, path);
  source.sha256 = current;
  for (const row of record.source_rollforwards.filter((row) => row.path === path)) {
    assert.equal(row.current_sha256, previous, path);
    row.current_sha256 = current;
  }
  record.source_rollforwards.push({ path, original_sha256: previous, current_sha256: current });
}

// Preserve the entire original .4 test source and every mapped assertion body.
// Current .5 oracle constants and the extra old-.4 refusal are explicit successors,
// not permission to rewrite frozen ownership records or historical bytes.
function applySolus5StateGoldenSuccessor(repository, record) {
  const path =
    'runtime/tests/AgenticPrReview.Runtime.Tests/Host/State/Cr1SolusStateEnvelopeTests.cs';
  const original = '454b7ee5cec7366e048d9087491e8a84716aa1d8da5ca8d7de26b78590c59163';
  const current = '49cada7f85d54797f38286e71640f1e53d78973422156daf6a9bd1e8a5cf6284';
  const wide = 'b088bf1a2ffb7e5b304d9cb4a72229d0b7dc5a804cd7e6a873a2f1535ef1e1aa';
  const repaired = '75544ac6e9e0e51426c0d264f38adb5b42030b73f8e8533bdb1e982e0e95a5a3';
  const replay = '80800e6dea400a144810b3cd98563690cf807e350b634801d6fec8dd7394e699';
  const capacity = '7ac68dc641dff73f852a52d7b8de6977a96355a65546f95fdc157b40a82933a9';
  const selected = 'bc1144a665eecd1cac9d88d1c2ed2694e78f7a26d518f3cedb35cc99e43d6b7a';
  const selectedBytes = pinned(repository, path, selected);
  let packageBytes = selectedBytes;
  const currentPackageInverse = [
    [
      '    private const string HistoricalInternal6Golden = "QVBSU09MMDEBABAAMC4xLjAtaW50ZXJuYWwuNhcAY3IxLXNvbHVzLWludGVybmFsNS1jYXABP1IPAjtZQx6Kz6YlRPKHYAIAAAABAAAAP9AjZQIgg2cvi6QQLLXv0B8HGVJjSdJEthSKTTmMuToRERERERERERERERERERERERERERERERERERERERERESIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiABEiM0RVZneImaq7zN3u/xAhMkNUZXaHmKm6y9zt/g//7t3Mu6qZiHdmVUQzIhEAVGNygZCrze8BI0VniavN7wgAAAAA/4DAQQp7fQ==";\n    private const string Golden = "QVBSU09MMDEBABAAMC4xLjAtaW50ZXJuYWwuNxcAY3IxLXNvbHVzLWludGVybmFsNy1jYXABP1IPAjtZQx6Kz6YlRPKHYAIAAAABAAAA5WAVBw+muxo7pvG7ycT0rCWO6UhVNO8AqtprPvjMvFcRERERERERERERERERERERERERERERERERERERERERESIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiABEiM0RVZneImaq7zN3u/xAhMkNUZXaHmKm6y9zt/g//7t3Mu6qZiHdmVUQzIhEAVGNygZCrze8BI0VniavN7wgAAAAA/4DAQQp7fQ==";\n    private const string GoldenHash = "0f8ccf0543716bb593bf41bbc5e1deb166a6e943e4d877716b6eda36c432d636";\n',
      '    private const string Golden = "QVBSU09MMDEBABAAMC4xLjAtaW50ZXJuYWwuNhcAY3IxLXNvbHVzLWludGVybmFsNS1jYXABP1IPAjtZQx6Kz6YlRPKHYAIAAAABAAAAP9AjZQIgg2cvi6QQLLXv0B8HGVJjSdJEthSKTTmMuToRERERERERERERERERERERERERERERERERERERERERESIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiABEiM0RVZneImaq7zN3u/xAhMkNUZXaHmKm6y9zt/g//7t3Mu6qZiHdmVUQzIhEAVGNygZCrze8BI0VniavN7wgAAAAA/4DAQQp7fQ==";\n    private const string GoldenHash = "eff7a089e14e70990177c651f4973fde5d5d0f34db5d7c54674d6a12fd22816f";\n',
    ],
    ['    [InlineData(HistoricalInternal6Golden)]\n', ''],
    [
      '    public void PreviousPackageOrProfileIsIncompatible(string golden)\n',
      '    public void PreviousProfileWithSamePackageIsIncompatible(string golden)\n',
    ],
  ];
  for (const [inserted, previous] of currentPackageInverse) {
    const fragment = Buffer.from(inserted);
    const offset = packageBytes.indexOf(fragment);
    assert.ok(
      offset >= 0 && packageBytes.indexOf(fragment, offset + 1) < 0,
      'unique exact current package oracle inverse',
    );
    packageBytes = Buffer.concat([
      packageBytes.subarray(0, offset),
      Buffer.from(previous),
      packageBytes.subarray(offset + fragment.length),
    ]);
  }
  assert.equal(
    sha(packageBytes),
    '564c0eb8d6559e1d2ddd0fe36d359ff90e21eb2939224bc4fed2d7f5eac6e2bd',
    'complete .6 package oracle predecessor',
  );
  const packageInverse = [
    [
      '    private const string HistoricalInternal5CapacityGolden = "QVBSU09MMDEBABAAMC4xLjAtaW50ZXJuYWwuNRcAY3IxLXNvbHVzLWludGVybmFsNS1jYXABP1IPAjtZQx6Kz6YlRPKHYAIAAAABAAAAGTUxTlUrqJ5yw9zWBP1JJAhlzLa6RK8LTLzf2oqnD/wRERERERERERERERERERERERERERERERERERERERERESIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiABEiM0RVZneImaq7zN3u/xAhMkNUZXaHmKm6y9zt/g//7t3Mu6qZiHdmVUQzIhEAVGNygZCrze8BI0VniavN7wgAAAAA/4DAQQp7fQ==";\n    private const string Golden = "QVBSU09MMDEBABAAMC4xLjAtaW50ZXJuYWwuNhcAY3IxLXNvbHVzLWludGVybmFsNS1jYXABP1IPAjtZQx6Kz6YlRPKHYAIAAAABAAAAP9AjZQIgg2cvi6QQLLXv0B8HGVJjSdJEthSKTTmMuToRERERERERERERERERERERERERERERERERERERERERESIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiABEiM0RVZneImaq7zN3u/xAhMkNUZXaHmKm6y9zt/g//7t3Mu6qZiHdmVUQzIhEAVGNygZCrze8BI0VniavN7wgAAAAA/4DAQQp7fQ==";\n    private const string GoldenHash = "eff7a089e14e70990177c651f4973fde5d5d0f34db5d7c54674d6a12fd22816f";\n',
      '    private const string Golden = "QVBSU09MMDEBABAAMC4xLjAtaW50ZXJuYWwuNRcAY3IxLXNvbHVzLWludGVybmFsNS1jYXABP1IPAjtZQx6Kz6YlRPKHYAIAAAABAAAAGTUxTlUrqJ5yw9zWBP1JJAhlzLa6RK8LTLzf2oqnD/wRERERERERERERERERERERERERERERERERERERERERESIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiABEiM0RVZneImaq7zN3u/xAhMkNUZXaHmKm6y9zt/g//7t3Mu6qZiHdmVUQzIhEAVGNygZCrze8BI0VniavN7wgAAAAA/4DAQQp7fQ==";\n    private const string GoldenHash = "de8834a5f3b62dd62523ec6cd8150a01691d88a62cd6b12c23e68cf4d7197004";\n',
    ],
    [
      '    [Fact]\n    public void HistoricalInternal5CapacityRecordCannotSelectTheCurrentReader()\n    {\n        var literal = Convert.FromBase64String(HistoricalInternal5CapacityGolden);\n        Assert.False(SolusRestrictedStateSnapshotCodec.TryRead(literal, Compatibility(), out var read, out var failure));\n        Assert.Null(read);\n        Assert.Equal(SolusRestrictedStateFailure.Incompatible, failure);\n    }\n\n',
      '',
    ],
  ];
  let capacityBytes = packageBytes;
  for (const [inserted, previous] of packageInverse) {
    const fragment = Buffer.from(inserted);
    const offset = capacityBytes.indexOf(fragment);
    assert.ok(
      offset >= 0 && capacityBytes.indexOf(fragment, offset + 1) < 0,
      'unique exact package oracle inverse',
    );
    capacityBytes = Buffer.concat([
      capacityBytes.subarray(0, offset),
      Buffer.from(previous),
      capacityBytes.subarray(offset + fragment.length),
    ]);
  }
  assert.equal(sha(capacityBytes), capacity, 'complete .5 package oracle predecessor');
  let replayBytes = capacityBytes;
  const capacityInverse = [
    [
      '    private const string Golden = "QVBSU09MMDEBABAAMC4xLjAtaW50ZXJuYWwuNRcAY3IxLXNvbHVzLWludGVybmFsNS1jYXABP1IPAjtZQx6Kz6YlRPKHYAIAAAABAAAAGTUxTlUrqJ5yw9zWBP1JJAhlzLa6RK8LTLzf2oqnD/wRERERERERERERERERERERERERERERERERERERERERESIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiABEiM0RVZneImaq7zN3u/xAhMkNUZXaHmKm6y9zt/g//7t3Mu6qZiHdmVUQzIhEAVGNygZCrze8BI0VniavN7wgAAAAA/4DAQQp7fQ==";\n    private const string GoldenHash = "de8834a5f3b62dd62523ec6cd8150a01691d88a62cd6b12c23e68cf4d7197004";\n    private const string HistoricalInternal5ReplayGolden = "QVBSU09MMDEBABAAMC4xLjAtaW50ZXJuYWwuNRcAY3IxLXNvbHVzLWludGVybmFsNS1yOGsBP1IPAjtZQx6Kz6YlRPKHYAIAAAABAAAAGTUxTlUrqJ5yw9zWBP1JJAhlzLa6RK8LTLzf2oqnD/wRERERERERERERERERERERERERERERERERERERERERESIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiABEiM0RVZneImaq7zN3u/xAhMkNUZXaHmKm6y9zt/g//7t3Mu6qZiHdmVUQzIhEAVGNygZCrze8BI0VniavN7wgAAAAA/4DAQQp7fQ==";\n',
      '    private const string Golden = "QVBSU09MMDEBABAAMC4xLjAtaW50ZXJuYWwuNRcAY3IxLXNvbHVzLWludGVybmFsNS1yOGsBP1IPAjtZQx6Kz6YlRPKHYAIAAAABAAAAGTUxTlUrqJ5yw9zWBP1JJAhlzLa6RK8LTLzf2oqnD/wRERERERERERERERERERERERERERERERERERERERERESIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiABEiM0RVZneImaq7zN3u/xAhMkNUZXaHmKm6y9zt/g//7t3Mu6qZiHdmVUQzIhEAVGNygZCrze8BI0VniavN7wgAAAAA/4DAQQp7fQ==";\n    private const string GoldenHash = "627fcd5366eacf65107a44887a7d088f3f61cbc24f6abe83770085f06c705891";\n',
    ],
    [
      '    [InlineData(HistoricalInternal5SmallReplayGolden)]\n    [InlineData(HistoricalInternal5ReplayGolden)]\n',
      '    [InlineData(HistoricalInternal5SmallReplayGolden)]\n',
    ],
  ];
  for (const [inserted, previous] of capacityInverse) {
    const fragment = Buffer.from(inserted);
    const offset = replayBytes.indexOf(fragment);
    assert.ok(
      offset >= 0 && replayBytes.indexOf(fragment, offset + 1) < 0,
      'unique exact capacity oracle inverse',
    );
    replayBytes = Buffer.concat([
      replayBytes.subarray(0, offset),
      Buffer.from(previous),
      replayBytes.subarray(offset + fragment.length),
    ]);
  }
  assert.equal(sha(replayBytes), replay, 'complete replay state oracle predecessor');
  let repairedBytes = replayBytes;
  const replayInverse = [
    [
      '    private const string Golden = "QVBSU09MMDEBABAAMC4xLjAtaW50ZXJuYWwuNRcAY3IxLXNvbHVzLWludGVybmFsNS1yOGsBP1IPAjtZQx6Kz6YlRPKHYAIAAAABAAAAGTUxTlUrqJ5yw9zWBP1JJAhlzLa6RK8LTLzf2oqnD/wRERERERERERERERERERERERERERERERERERERERERESIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiABEiM0RVZneImaq7zN3u/xAhMkNUZXaHmKm6y9zt/g//7t3Mu6qZiHdmVUQzIhEAVGNygZCrze8BI0VniavN7wgAAAAA/4DAQQp7fQ==";\n    private const string GoldenHash = "627fcd5366eacf65107a44887a7d088f3f61cbc24f6abe83770085f06c705891";\n    private const string HistoricalInternal5SmallReplayGolden = "QVBSU09MMDEBABAAMC4xLjAtaW50ZXJuYWwuNRcAY3IxLXNvbHVzLWludGVybmFsNS1yMWYBP1IPAjtZQx6Kz6YlRPKHYAIAAAABAAAAGTUxTlUrqJ5yw9zWBP1JJAhlzLa6RK8LTLzf2oqnD/wRERERERERERERERERERERERERERERERERERERERERESIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiABEiM0RVZneImaq7zN3u/xAhMkNUZXaHmKm6y9zt/g//7t3Mu6qZiHdmVUQzIhEAVGNygZCrze8BI0VniavN7wgAAAAA/4DAQQp7fQ==";\n',
      '    private const string Golden = "QVBSU09MMDEBABAAMC4xLjAtaW50ZXJuYWwuNRcAY3IxLXNvbHVzLWludGVybmFsNS1yMWYBP1IPAjtZQx6Kz6YlRPKHYAIAAAABAAAAGTUxTlUrqJ5yw9zWBP1JJAhlzLa6RK8LTLzf2oqnD/wRERERERERERERERERERERERERERERERERERERERERESIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiABEiM0RVZneImaq7zN3u/xAhMkNUZXaHmKm6y9zt/g//7t3Mu6qZiHdmVUQzIhEAVGNygZCrze8BI0VniavN7wgAAAAA/4DAQQp7fQ==";\n    private const string GoldenHash = "a073ee9348028770fd6521ee8e435e1327cab750c8d22cdf4139dd64d5b6cee3";\n',
    ],
    [
      '    [InlineData(HistoricalInternal5NoRepairGolden)]\n    [InlineData(HistoricalInternal5SmallReplayGolden)]\n',
      '    [InlineData(HistoricalInternal5NoRepairGolden)]\n',
    ],
  ];
  for (const [inserted, previous] of replayInverse) {
    const fragment = Buffer.from(inserted);
    const offset = repairedBytes.indexOf(fragment);
    assert.ok(
      offset >= 0 && repairedBytes.indexOf(fragment, offset + 1) < 0,
      'unique exact replay oracle inverse',
    );
    repairedBytes = Buffer.concat([
      repairedBytes.subarray(0, offset),
      Buffer.from(previous),
      repairedBytes.subarray(offset + fragment.length),
    ]);
  }
  assert.equal(sha(repairedBytes), repaired, 'complete small replay state oracle predecessor');
  let wideBytes = repairedBytes;
  const repairInverse = [
    [
      '    private const string Golden = "QVBSU09MMDEBABAAMC4xLjAtaW50ZXJuYWwuNRcAY3IxLXNvbHVzLWludGVybmFsNS1yMWYBP1IPAjtZQx6Kz6YlRPKHYAIAAAABAAAAGTUxTlUrqJ5yw9zWBP1JJAhlzLa6RK8LTLzf2oqnD/wRERERERERERERERERERERERERERERERERERERERERESIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiABEiM0RVZneImaq7zN3u/xAhMkNUZXaHmKm6y9zt/g//7t3Mu6qZiHdmVUQzIhEAVGNygZCrze8BI0VniavN7wgAAAAA/4DAQQp7fQ==";\n    private const string GoldenHash = "a073ee9348028770fd6521ee8e435e1327cab750c8d22cdf4139dd64d5b6cee3";\n    private const string HistoricalInternal5NoRepairGolden = "QVBSU09MMDEBABAAMC4xLjAtaW50ZXJuYWwuNRcAY3IxLXNvbHVzLWludGVybmFsNS0zMm0BP1IPAjtZQx6Kz6YlRPKHYAIAAAABAAAAGTUxTlUrqJ5yw9zWBP1JJAhlzLa6RK8LTLzf2oqnD/wRERERERERERERERERERERERERERERERERERERERERESIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiABEiM0RVZneImaq7zN3u/xAhMkNUZXaHmKm6y9zt/g//7t3Mu6qZiHdmVUQzIhEAVGNygZCrze8BI0VniavN7wgAAAAA/4DAQQp7fQ==";\n',
      '    private const string Golden = "QVBSU09MMDEBABAAMC4xLjAtaW50ZXJuYWwuNRcAY3IxLXNvbHVzLWludGVybmFsNS0zMm0BP1IPAjtZQx6Kz6YlRPKHYAIAAAABAAAAGTUxTlUrqJ5yw9zWBP1JJAhlzLa6RK8LTLzf2oqnD/wRERERERERERERERERERERERERERERERERERERERERESIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiABEiM0RVZneImaq7zN3u/xAhMkNUZXaHmKm6y9zt/g//7t3Mu6qZiHdmVUQzIhEAVGNygZCrze8BI0VniavN7wgAAAAA/4DAQQp7fQ==";\n    private const string GoldenHash = "a956d27d261a4a4df9445e115ad0015651b8c9dfcfeb729dcc8684f6b84af05a";\n',
    ],
    [
      '    [Theory]\n    [InlineData(HistoricalInternal5NarrowGolden)]\n    [InlineData(HistoricalInternal5NoRepairGolden)]\n    public void PreviousProfileWithSamePackageIsIncompatible(string golden)\n    {\n        var literal = Convert.FromBase64String(golden);\n',
      '    [Fact]\n    public void NarrowProfileWithSamePackageIsIncompatible()\n    {\n        var literal = Convert.FromBase64String(HistoricalInternal5NarrowGolden);\n',
    ],
  ];
  for (const [inserted, previous] of repairInverse) {
    const fragment = Buffer.from(inserted);
    const offset = wideBytes.indexOf(fragment);
    assert.ok(
      offset >= 0 && wideBytes.indexOf(fragment, offset + 1) < 0,
      'unique exact repair oracle inverse',
    );
    wideBytes = Buffer.concat([
      wideBytes.subarray(0, offset),
      Buffer.from(previous),
      wideBytes.subarray(offset + fragment.length),
    ]);
  }
  assert.equal(sha(wideBytes), wide, 'complete pre-repair .5 state oracle predecessor');
  const narrowInverse = [
    [
      '    private const string Golden = "QVBSU09MMDEBABAAMC4xLjAtaW50ZXJuYWwuNRcAY3IxLXNvbHVzLWludGVybmFsNS0zMm0BP1IPAjtZQx6Kz6YlRPKHYAIAAAABAAAAGTUxTlUrqJ5yw9zWBP1JJAhlzLa6RK8LTLzf2oqnD/wRERERERERERERERERERERERERERERERERERERERERESIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiABEiM0RVZneImaq7zN3u/xAhMkNUZXaHmKm6y9zt/g//7t3Mu6qZiHdmVUQzIhEAVGNygZCrze8BI0VniavN7wgAAAAA/4DAQQp7fQ==";\n    private const string GoldenHash = "a956d27d261a4a4df9445e115ad0015651b8c9dfcfeb729dcc8684f6b84af05a";\n    private const string HistoricalInternal5NarrowGolden = "QVBSU09MMDEBABAAMC4xLjAtaW50ZXJuYWwuNRcAY3IxLXNvbHVzLWludGVybmFsNC1kZXYBP1IPAjtZQx6Kz6YlRPKHYAIAAAABAAAAGTUxTlUrqJ5yw9zWBP1JJAhlzLa6RK8LTLzf2oqnD/wRERERERERERERERERERERERERERERERERERERERERESIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiABEiM0RVZneImaq7zN3u/xAhMkNUZXaHmKm6y9zt/g//7t3Mu6qZiHdmVUQzIhEAVGNygZCrze8BI0VniavN7wgAAAAA/4DAQQp7fQ==";\n',
      '    private const string Golden = "QVBSU09MMDEBABAAMC4xLjAtaW50ZXJuYWwuNRcAY3IxLXNvbHVzLWludGVybmFsNC1kZXYBP1IPAjtZQx6Kz6YlRPKHYAIAAAABAAAAGTUxTlUrqJ5yw9zWBP1JJAhlzLa6RK8LTLzf2oqnD/wRERERERERERERERERERERERERERERERERERERERERESIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiABEiM0RVZneImaq7zN3u/xAhMkNUZXaHmKm6y9zt/g//7t3Mu6qZiHdmVUQzIhEAVGNygZCrze8BI0VniavN7wgAAAAA/4DAQQp7fQ==";\n    private const string GoldenHash = "ec3a71ed0c9843677bb4454ce6b1417a5b412579f12623b117fdb0a13e656564";\n',
    ],
    [
      '    [Fact]\n    public void NarrowProfileWithSamePackageIsIncompatible()\n    {\n        var literal = Convert.FromBase64String(HistoricalInternal5NarrowGolden);\n        Assert.False(SolusRestrictedStateSnapshotCodec.TryRead(literal, Compatibility(), out var read, out var failure));\n        Assert.Null(read);\n        Assert.Equal(SolusRestrictedStateFailure.Incompatible, failure);\n    }\n\n',
      '',
    ],
  ];
  let bytes = wideBytes;
  for (const [inserted, previous] of narrowInverse) {
    const fragment = Buffer.from(inserted);
    const offset = bytes.indexOf(fragment);
    assert.ok(
      offset >= 0 && bytes.indexOf(fragment, offset + 1) < 0,
      'unique exact wide oracle inverse',
    );
    bytes = Buffer.concat([
      bytes.subarray(0, offset),
      Buffer.from(previous),
      bytes.subarray(offset + fragment.length),
    ]);
  }
  assert.equal(sha(bytes), current, 'complete narrow .5 state oracle predecessor');
  // Exactly these two reviewed insert/replace fragments invert this adoption.
  // No pattern stripping or unknown edit can be accepted as the predecessor.
  const inverse = [
    [
      '    private const string HistoricalInternal4Golden = "QVBSU09MMDEBABAAMC4xLjAtaW50ZXJuYWwuNBcAY3IxLXNvbHVzLWludGVybmFsNC1kZXYBP1IPAjtZQx6Kz6YlRPKHYAIAAAABAAAAreUFzf9ppSaulRCbYlgAQwTntQSy6zt8mx/sOWTXSUkRERERERERERERERERERERERERERERERERERERERERESIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiABEiM0RVZneImaq7zN3u/xAhMkNUZXaHmKm6y9zt/g//7t3Mu6qZiHdmVUQzIhEAVGNygZCrze8BI0VniavN7wgAAAAA/4DAQQp7fQ==";\n    private const string HistoricalInternal4Hash = "3dcd06b687f726cfd44ca13ecbe3459d71039ca660ec13b872cc0dbc6efd462e";\n    private const string Golden = "QVBSU09MMDEBABAAMC4xLjAtaW50ZXJuYWwuNRcAY3IxLXNvbHVzLWludGVybmFsNC1kZXYBP1IPAjtZQx6Kz6YlRPKHYAIAAAABAAAAGTUxTlUrqJ5yw9zWBP1JJAhlzLa6RK8LTLzf2oqnD/wRERERERERERERERERERERERERERERERERERERERERESIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiABEiM0RVZneImaq7zN3u/xAhMkNUZXaHmKm6y9zt/g//7t3Mu6qZiHdmVUQzIhEAVGNygZCrze8BI0VniavN7wgAAAAA/4DAQQp7fQ==";\n    private const string GoldenHash = "ec3a71ed0c9843677bb4454ce6b1417a5b412579f12623b117fdb0a13e656564";\n',
      '    private const string Golden = "QVBSU09MMDEBABAAMC4xLjAtaW50ZXJuYWwuNBcAY3IxLXNvbHVzLWludGVybmFsNC1kZXYBP1IPAjtZQx6Kz6YlRPKHYAIAAAABAAAAreUFzf9ppSaulRCbYlgAQwTntQSy6zt8mx/sOWTXSUkRERERERERERERERERERERERERERERERERERERERERESIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiABEiM0RVZneImaq7zN3u/xAhMkNUZXaHmKm6y9zt/g//7t3Mu6qZiHdmVUQzIhEAVGNygZCrze8BI0VniavN7wgAAAAA/4DAQQp7fQ==";\n    private const string GoldenHash = "3dcd06b687f726cfd44ca13ecbe3459d71039ca660ec13b872cc0dbc6efd462e";\n',
    ],
    [
      '        Assert.False(SolusRestrictedStateSnapshotCodec.TryRead(literal, Compatibility(), out var read, out var failure));\n        Assert.Null(read);\n        Assert.Equal(SolusRestrictedStateFailure.Incompatible, failure);\n        var access = RestrictedStateTestData.Access(); var binding = RestrictedStateTestData.Binding(); var keys = new TestKeyResolver();\n        Assert.True(RestrictedStateEnvelope.TryEncrypt(access, binding, literal, keys, out var envelope, out _));\n        var lineage = Lineage(binding, envelope!, SolusRestrictedStateSnapshotCodec.RecordSha256(literal));\n        Assert.False(SolusRestrictedStateSnapshotCodec.TryRestore(access, binding, lineage, envelope, Compatibility(),\n            RestrictedStateTestData.Now, keys, out read, out failure));\n        Assert.Null(read);\n        Assert.Equal(SolusRestrictedStateFailure.Incompatible, failure);\n    }\n\n    [Fact]\n    public void HistoricalInternal4RecordCannotSelectAnOlderReaderOrFreshFallback()\n    {\n        var literal = Convert.FromBase64String(HistoricalInternal4Golden);\n        Assert.Equal(HistoricalInternal4Hash, SolusRestrictedStateSnapshotCodec.RecordSha256(literal));\n',
      '',
    ],
  ];
  let predecessor = bytes;
  for (const [inserted, previous] of inverse) {
    const fragment = Buffer.from(inserted);
    const offset = predecessor.indexOf(fragment);
    assert.ok(
      offset >= 0 && predecessor.indexOf(fragment, offset + 1) < 0,
      'unique exact state oracle inverse',
    );
    predecessor = Buffer.concat([
      predecessor.subarray(0, offset),
      Buffer.from(previous),
      predecessor.subarray(offset + fragment.length),
    ]);
  }
  assert.equal(sha(predecessor), original, 'complete .4 state oracle predecessor');
  const source = record.current_sources.find((row) => row.path === path);
  assert.equal(source.sha256, original);
  source.sha256 = selected;
  for (const row of [...record.current_owners, ...record.code_owners].filter(
    (row) => row.source === path,
  )) {
    assert.equal(row.source_sha256, original);
    const body = predecessor.subarray(row.utf8_start, row.utf8_start + row.utf8_length);
    assert.equal(sha(body), row.body_sha256);
    const offset = selectedBytes.indexOf(body);
    assert.ok(offset >= 0 && selectedBytes.indexOf(body, offset + 1) < 0, row.method);
    row.source_sha256 = selected;
    row.utf8_start = offset;
  }
  record.source_rollforwards.push({ path, original_sha256: original, current_sha256: selected });
  return { path, original, current: selected, predecessor, bytes: selectedBytes };
}

// Roll forward the exact current Host diagnostic sources. Frozen
// ownership records and execution qualification retain their original meaning.
function applyManagedDiagnosticSuccessor(record) {
  for (const [path, original, current] of [
    [
      'runtime/src/AgenticPrReview.Runtime/Host/Action/ActionHostCoordinator.cs',
      'd61457af620b1ed64226457c0a2af80372672b0b55ebf1baf022dbeea5d73eef',
      'e35a9c5db87ec2659fb8b6eaee5ddad4d7be2cf03d1e2914d95167d580d17b44',
    ],
    [
      'runtime/src/AgenticPrReview.Runtime/Host/Action/Serialization/ActionHostFinalProjection.cs',
      'c12f45bfad66416fa3653f18b8942321abe0d4d1e38cdb401d0b6f35f74d0069',
      '6e4f659d54877e66c7a9cc2656419c2e3f110fc1788fe1c0ece6b1525141f70a',
    ],
    [
      'runtime/src/AgenticPrReview.Runtime/Host/Action/Serialization/ActionHostJsonContext.cs',
      '0edf2087be2254b71269665c9c33c83aacbebf05be8b4d1e42acca4dcc02a612',
      'cb24dce32b2681f4494fc2087954ba84e0000acd955b90a198eb69dc40282d69',
    ],
  ]) {
    const source = record.current_sources.find((row) => row.path === path);
    assert.equal(source.sha256, original, path);
    source.sha256 = current;
    for (const row of record.source_rollforwards.filter((row) => row.path === path)) {
      assert.equal(row.current_sha256, original, path);
      row.current_sha256 = current;
    }
    record.source_rollforwards.push({ path, original_sha256: original, current_sha256: current });
  }
}

// Exact accepted test-only trusted proof successors. Frozen ownership/origin records
// and ordinary composition bytes retain their meaning; these pins are not execution evidence.
function applyTrustedProofFixtureSuccessors(record) {
  const successors = [
    [
      'runtime/tests/ActionHostTrustedProofPayload/AgenticPrReview.Runtime.ActionHostTrustedProofPayload.csproj',
      '8aea5315e2649072525358ff02f9cecc7cf71b260aca1f372a6e88df07cf0a57',
      'f5b09bb21feb7ec8ca47927047099a4056df380f24c66c60e7b8a5c7be927656',
    ],
    [
      'runtime/tests/ActionHostTrustedProofPayload/TrustedProofPayloadComposition.cs',
      '85ac2893fb1241d869d1282069c04c63b62c643cbb0aaec08ecd3863fd3534b2',
      'c4d21f883319146fb18a2c68c1558733148acf66dee5de6e69bad0c752508a2c',
    ],
    [
      'runtime/tests/AgenticPrReview.Runtime.Tests/Host/Action/TrustedProof/TrustedProofArchitectureTests.cs',
      'd16136ce7a36d70b139e7c9888937ab3855e75e45f5f79622358c86e1c259fda',
      '72b0992a5656f04eb4b7f9aabaa798e6d0bc64c7af40bd3fe515ccd35b040771',
    ],
    // The synthetic platform closes its listener once. Rebind only its current closure.
    [
      'runtime/tests/ActionHostVerifierFixture/SyntheticOfficialPlatform.cs',
      'd4be13bae4b18e8da800eb3dad7f867d0a56670fac617a734d9cff8f0deb2907',
      '5e528b2e37d108087feb59478ed430389ea63e7f943b9e350990f6e326c95f06',
    ],
    [
      'runtime/tests/AgenticPrReview.Runtime.Tests/Host/Action/TrustedProof/TrustedProofArchitectureTests.cs',
      '72b0992a5656f04eb4b7f9aabaa798e6d0bc64c7af40bd3fe515ccd35b040771',
      '8fc28e45c5701c84acf751b1651ccfe1ff3cda2f9dfc167346c52cc67a7b8b98',
    ],
  ];
  for (const [path, previous, current] of successors) {
    const sources = record.current_sources.filter((row) => row.path === path);
    assert.equal(sources.length, 1, path);
    assert.equal(sources[0].sha256, previous, path);
    // No historical body mapping is silently rebound by this source-only successor.
    assert.equal(
      [...record.current_owners, ...record.code_owners].some((row) => row.source === path),
      false,
      path,
    );
    sources[0].sha256 = current;
    for (const row of record.source_rollforwards.filter((row) => row.path === path)) {
      assert.equal(row.current_sha256, previous, path);
      row.current_sha256 = current;
    }
    record.source_rollforwards.push({ path, original_sha256: previous, current_sha256: current });
    const framework = record.framework_successor.sources.filter((row) => row.path === path);
    assert.ok(framework.length <= 1, path);
    for (const row of framework) {
      assert.equal(row.current_sha256, previous, path);
      row.current_sha256 = current;
    }
  }
  record.framework_successor.current_digest = sha(
    record.framework_successor.sources
      .map((row) => row.path + '\0' + row.current_sha256 + '\n')
      .join(''),
  );
}

// The current format-repair cases extend one existing fixture method.
function applySolusFormatRepairFixtureSuccessor(repository, record) {
  const path = 'runtime/tests/SolusToolAdapterFixture/RuntimeTests.cs';
  const previous = 'aab11d0ab8d82c3ca7f9876912b1874bcbaf2c655cfefce2aa6c7bb3cf8d0466';
  const current = '509416b6ff782f7e93728b26c9e7bb0985b6e9fba4e926922b4b6483d960e0f3';
  const bytes = pinned(repository, path, current);
  const source = record.current_sources.find((row) => row.path === path);
  assert.equal(source.sha256, previous, path);
  source.sha256 = current;
  const start = 23499;
  const oldLength = 3176;
  const addedBytes = 315;
  for (const row of record.code_owners.filter((entry) => entry.source === path)) {
    assert.equal(row.source_sha256, previous, row.method);
    row.source_sha256 = current;
    if (row.method === 'RejectedFinal') {
      assert.equal(row.utf8_start, start);
      assert.equal(row.utf8_length, oldLength);
      assert.equal(
        row.body_sha256,
        '6497476deaf3f262b195831d7db1cdfc3a50fdd5c88398b7e546ab3819637504',
      );
      row.utf8_length += addedBytes;
      row.body_sha256 = '0ec96e542d9f081e18eb1649a5f82aa2b2f55725cc7095f543044b0143e9cf00';
    } else if (row.utf8_start >= start + oldLength) {
      row.utf8_start += addedBytes;
    } else {
      assert.ok(row.utf8_start + row.utf8_length <= start, row.method);
    }
    assert.equal(
      sha(bytes.subarray(row.utf8_start, row.utf8_start + row.utf8_length)),
      row.body_sha256,
    );
  }
  record.source_rollforwards.push({ path, original_sha256: previous, current_sha256: current });
}

function readWideProviderFixtureSuccessors(repository) {
  return readFixtureRevisions(
    repository,
    [
      [
        'runtime/tests/SolusProviderAccountingFixture/RuntimeBudgetTests.cs',
        'b9c446debcfa3a615c9e49523c2a315fd111892f1fea5e650f33450030beb412',
        '21611f4e4de1caefad0f2cbc77d9ddf3ed5773e30a73381d3a6f1e8162dec325',
        [
          [4028, 4028, 42, ''],
          [4264, 4306, 1479, ''],
          [
            18276,
            19797,
            122,
            '        using var limited = F.Bridge(limitHandler, new(100, 100, Cr1DevelopmentProfile.ProviderOutputTokens - 1));\n',
          ],
        ],
      ],
      [
        'runtime/tests/SolusProviderAccountingFixture/ProviderBridgeTests.cs',
        'dd3f663abb08d899eb7bd157ed006ca7b4cabdfc5feb020397756ba5f84b10e4',
        '7d720fb2b1c8e7dcfe6e7dd73e7f07307e77b6525281baf867bcdb0a657ae764',
        [
          [
            2099,
            2099,
            118,
            '            responseCap: Cr1DevelopmentProfile.WireResponseBytes, timeout: providerTimeout);\n',
          ],
          [
            4860,
            4885,
            159,
            '            responseCap: Cr1DevelopmentProfile.WireResponseBytes, credential: "replacement-synthetic-key", timeout: providerTimeout);\n',
          ],
          [8947, 8997, 79, '            using var provider = F.Provider(handler);\n'],
        ],
      ],
    ],
    new Map(),
  );
}

// Keep fixture source proofs reversible across the provider diagnostic adoption.
function readProviderFixtureSuccessors(repository, successors) {
  const revisions = [
    [
      'runtime/tests/SolusProviderAccountingFixture/RuntimeBudgetTests.cs',
      '71b1343cab103317617013f4a82c2c15bb5107a6171c31eb5947ddd71322988e',
      'b9c446debcfa3a615c9e49523c2a315fd111892f1fea5e650f33450030beb412',
      [
        [
          18276,
          18276,
          356,
          '        using var limited = F.Bridge(limitHandler);\n        var data = Enumerable.Range(0, 16).Select(_ => new AgentInput(AgentInputSource.Repository, new(\'x\', 4096))).ToArray();\n        var limit = await F.Run(limited, data: data);\n        F.Check(limit.Termination == ActionHostTerminationReason.ResourceLimit && !limit.EligibleForProductValidation && limitHandler.Sends == 0, "runtime_resource_limit");\n',
        ],
      ],
    ],
    [
      'runtime/tests/SolusProviderAccountingFixture/ProviderBridgeTests.cs',
      '15c409e78b17c898dc7bfffdac9d2886e15b56bbfbbd294c3b734d9f1d3ec6bc',
      'dd3f663abb08d899eb7bd157ed006ca7b4cabdfc5feb020397756ba5f84b10e4',
      [
        [61, 61, 37, ''],
        [1863, 1900, 292, '        using var provider = F.Provider(handler);\n'],
        [
          4478,
          4757,
          237,
          '        using var fresh = F.Provider(freshHandler, credential: "replacement-synthetic-key");\n',
        ],
        [
          8298,
          8721,
          226,
          "            using var handler = new ControlledHandler((_, _) => Task.FromResult(F.Http(F.Response(F.Usage(), reasoning: new('r', exact ? 2047 : 2048)))));\n",
        ],
        [
          8625,
          9119,
          156,
          '            F.Check(exact ? result.Response?.Continuation?.ByteCount == 2048 : result.Error == ProviderError.LimitExceeded, "continuation_byte_boundary");\n',
        ],
      ],
    ],
  ];
  return readFixtureRevisions(repository, revisions, successors);
}

function readFixtureRevisions(repository, revisions, successors) {
  return new Map(
    revisions.map(([path, previous, current, edits]) => {
      const bytes = successors.get(path)?.predecessor ?? pinned(repository, path, current);
      assert.equal(sha(bytes), current, path);
      let predecessor = bytes;
      for (const [, currentStart, currentLength, original] of edits.slice().reverse()) {
        predecessor = Buffer.concat([
          predecessor.subarray(0, currentStart),
          Buffer.from(original),
          predecessor.subarray(currentStart + currentLength),
        ]);
      }
      assert.equal(sha(predecessor), previous, path);
      return [path, { previous, current, predecessor, bytes, edits }];
    }),
  );
}

function applyProviderFixtureSuccessors(record, revisions) {
  for (const [path, { previous, current, predecessor, bytes, edits }] of revisions) {
    const source = record.current_sources.find((row) => row.path === path);
    assert.equal(source.sha256, previous, path);
    source.sha256 = current;
    const offset = (original) => {
      let delta = 0;
      for (const [start, , length, removed] of edits) {
        const end = start + Buffer.byteLength(removed);
        assert.ok(original <= start || original >= end, path);
        if (end <= original) delta += length - Buffer.byteLength(removed);
      }
      return original + delta;
    };
    for (const row of [...record.current_owners, ...record.code_owners].filter(
      (entry) => entry.source === path,
    )) {
      assert.equal(row.source_sha256, previous, row.method);
      const end = row.utf8_start + row.utf8_length;
      assert.equal(sha(predecessor.subarray(row.utf8_start, end)), row.body_sha256, row.method);
      const start = offset(row.utf8_start);
      row.utf8_length = offset(end) - start;
      row.utf8_start = start;
      row.source_sha256 = current;
      row.body_sha256 = sha(bytes.subarray(start, start + row.utf8_length));
    }
    for (const row of record.source_rollforwards.filter((entry) => entry.path === path)) {
      assert.equal(row.current_sha256, previous, path);
      row.current_sha256 = current;
    }
    record.source_rollforwards.push({ path, original_sha256: previous, current_sha256: current });
  }
}

// These fixtures keep each previous assertion identity and advance only the reviewed numeric boundaries.
function applySolusCapacityFixtureSuccessors(repository, record, providerFixtures) {
  const successors = [
    [
      'runtime/tests/SolusProviderAccountingFixture/RuntimeBudgetTests.cs',
      'f25d021dc71b507c0dcb5968d54b200b6124d80765418825a861de4fcefb4c54',
      '71b1343cab103317617013f4a82c2c15bb5107a6171c31eb5947ddd71322988e',
      'ProfileInputAndAdmission',
      4270,
      3726,
      462,
      '15ebb473d416d19fd54e0ff46939b8a9318db99437b3c7df7807e0054d29f3e8',
      '198207668456bea883a118a142c48ceaba198d72a0cd428972fcb6d7d030654c',
    ],
    [
      'runtime/tests/AgenticPrReview.Runtime.Tests/Host/Action/ActionHostCompositionTests.Accounting.cs',
      'c9762e16bafc430e41602546247f4671acde7e9aed33ad6361853af88d7c9ff2',
      'c4821a791cd7094f713b40aa3bd75a87f3bf6ae062a52349721b835dcf84b1ad',
      'ReconciliationDeadlineReplacementRetainsSuccessfulReviewAccounting',
      5373,
      761,
      10,
      '93f5855d8131ffb31f434d620e0cf0b79203aa33290e8d97970a7e81873b1c3a',
      'cc02a78c3ba7682615fd8e5db022212866ed6c20750796b865aa381781b7c43b',
    ],
    [
      'runtime/tests/AgenticPrReview.Runtime.Tests/Host/State/Restore/AcceptedStateProductionEndToEndTests.cs',
      '120414c8d4b5c92cb49221917e9a52af4f6db1628e38610d8155c823f9331f62',
      'cf1448a5fdff2ee995971781c48bf75b182e7042351962c440c5340a47465a5a',
      'ExplicitAnchoredRetentionAuthorityCoversLateObservationWithoutRestart',
      2330,
      1219,
      0,
      '89bd2013768ee90547c1431a4205b8c2a038caa238d3075528be9e5fa4b491ef',
      'c70a7b3e2e733b7c8fe1b0f4606954515805cb2082523572bc9c8b6985e40361',
    ],
  ];
  for (const [
    path,
    previous,
    current,
    method,
    start,
    oldLength,
    addedBytes,
    oldBody,
    currentBody,
  ] of successors) {
    const bytes = providerFixtures.get(path)?.predecessor ?? pinned(repository, path, current);
    assert.equal(sha(bytes), current, path);
    const source = record.current_sources.find((row) => row.path === path);
    assert.equal(source.sha256, previous, path);
    source.sha256 = current;
    for (const row of [...record.current_owners, ...record.code_owners].filter(
      (entry) => entry.source === path,
    )) {
      assert.equal(row.source_sha256, previous, row.method);
      row.source_sha256 = current;
      if (row.method === method) {
        assert.equal(row.utf8_start, start);
        assert.equal(row.utf8_length, oldLength);
        assert.equal(row.body_sha256, oldBody);
        row.utf8_length += addedBytes;
        row.body_sha256 = currentBody;
        if (method === 'ExplicitAnchoredRetentionAuthorityCoversLateObservationWithoutRestart') {
          assert.deepEqual(row.attributes, [
            'Theory',
            'InlineData(1_200, true)',
            'InlineData(1_680, true)',
            'InlineData(1_681, false)',
          ]);
          row.attributes = [
            'Theory',
            'InlineData(1_200, true)',
            'InlineData(2_520, true)',
            'InlineData(2_521, false)',
          ];
          const origin = record.original_methods.find((entry) => entry.current === identity(row));
          assert.equal(origin.original.body_sha256, oldBody);
          assert.equal(origin.disposition.kind, 'unchanged-body');
          origin.disposition = {
            kind: 'current-owner-revised',
            reason:
              'The existing retention assertions now observe the managed 42-minute admission horizon at its exact boundary and one second past it.',
            equivalence_claimed: false,
          };
        }
      } else if (row.utf8_start >= start + oldLength) {
        row.utf8_start += addedBytes;
      } else {
        assert.ok(row.utf8_start + row.utf8_length <= start, row.method);
      }
      assert.equal(
        sha(bytes.subarray(row.utf8_start, row.utf8_start + row.utf8_length)),
        row.body_sha256,
      );
    }
    for (const rollforward of record.source_rollforwards.filter((entry) => entry.path === path)) {
      assert.equal(rollforward.current_sha256, previous, path);
      rollforward.current_sha256 = current;
    }
    record.source_rollforwards.push({ path, original_sha256: previous, current_sha256: current });
  }
}

// Preserve historical cleanup assertions while binding the no-write bootstrap
// regression and the authenticated recovery of an already stored empty record.
function applyEmptyTerminalCleanupFixtureSuccessor(repository, record) {
  const path =
    'runtime/tests/AgenticPrReview.Runtime.Tests/Host/State/Transactions/RetainedStateTransactionEndToEndTests.cs';
  const previous = 'afa004c153c8b248c7016025d94594d2044fe7de321a57cc37581523ab6caa43';
  const current = '5f125f2de0e2d8db659d4089a70e43ceb8f84d36aee2141ea39f123d92767307';
  const bytes = pinned(repository, path, current);
  const edits = [
    {
      method: 'InterruptedEmptyTerminalCleanupDoesNotBecomeP5Conflict',
      start: 80382,
      oldLength: 2146,
      length: 3024,
      oldBody: 'dd1c7fc161e76f268b4841a8336e1c6fd4643c3c4c7fc470502a0c1b1afb2c38',
      body: '4cb17639bc80017ca7f80ec78038f81435c674f59a5815176012d5e76f1b7744',
      reason:
        'The authenticated fixture seeds a stored empty record, verifies interrupted deletion keeps it, and checks recovery removes it without a second upload.',
    },
    {
      method: 'SuccessfulTwoRunCleanupProtectsSelectedPredecessor',
      start: 82528,
      oldLength: 4897,
      length: 5695,
      oldBody: '948ee29df653d5ba4d68e5375060a6954205d15bdc6a76c9760496c81a579782',
      body: 'ac4e49ad430b59b6c4dacbb52ce0c50fb95acd9857bd410fadda883728f3c220',
      reason:
        'Bootstrap cleanup with no targets now performs zero writes under a deletion fault and the distinct next head still consumes the accepted predecessor.',
    },
  ];
  const source = record.current_sources.find((row) => row.path === path);
  assert.equal(source.sha256, previous, path);
  source.sha256 = current;
  for (const row of record.current_owners.filter((entry) => entry.source === path)) {
    assert.equal(row.source_sha256, previous, row.method);
    const start = row.utf8_start;
    const change = edits.find((edit) => edit.method === row.method);
    const shift = edits.reduce((delta, edit) => {
      if (edit.start + edit.oldLength <= start) return delta + edit.length - edit.oldLength;
      assert.ok(edit === change || start + row.utf8_length <= edit.start, row.method);
      return delta;
    }, 0);
    if (change) {
      assert.equal(start, change.start, row.method);
      assert.equal(row.utf8_length, change.oldLength, row.method);
      assert.equal(row.body_sha256, change.oldBody, row.method);
      row.utf8_length = change.length;
      row.body_sha256 = change.body;
      const origin = record.original_methods.find((entry) => entry.current === identity(row));
      assert.equal(origin.original.body_sha256, change.oldBody, row.method);
      assert.equal(origin.disposition.kind, 'unchanged-body', row.method);
      origin.disposition = {
        kind: 'current-owner-revised',
        reason: change.reason,
        equivalence_claimed: false,
      };
      if (change === edits[1]) {
        const revisions = new Map([
          [
            'Assert.True(cleanup.Completed, cleanup.Code)',
            'Assert.True(bootstrapCleanup.Completed, bootstrapCleanup.Code)',
          ],
          [
            'Assert.Equal(bootstrapUploads + 1, fixture.Store.UploadCalls)',
            'Assert.Equal(bootstrapUploads, bootstrapUploadsAfterCleanup)',
          ],
          [
            'Assert.Equal(bootstrapDeletes + 1, fixture.Store.DeleteCalls)',
            'Assert.Equal(bootstrapDeletes, bootstrapDeletesAfterCleanup)',
          ],
          [
            'Assert.True(bootstrapObjects.SequenceEqual(fixture.Store.Objects))',
            'Assert.True(bootstrapObjects.SequenceEqual(bootstrapObjectsAfterCleanup))',
          ],
        ]);
        for (const assertion of origin.assertion_dispositions) {
          const revised = revisions.get(assertion.original_expression);
          if (revised !== undefined) {
            assertion.current_expression = revised;
            assertion.disposition = 'expression-revised-in-current-domain';
            revisions.delete(assertion.original_expression);
          }
        }
        assert.equal(revisions.size, 0, row.method);
      }
    }
    row.source_sha256 = current;
    row.utf8_start += shift;
    assert.equal(
      sha(bytes.subarray(row.utf8_start, row.utf8_start + row.utf8_length)),
      row.body_sha256,
      row.method,
    );
  }
  for (const rollforward of record.source_rollforwards.filter((entry) => entry.path === path)) {
    assert.equal(rollforward.current_sha256, previous, path);
    rollforward.current_sha256 = current;
  }
  record.source_rollforwards.push({ path, original_sha256: previous, current_sha256: current });
}

// Higher-attempt recovery still preserves durable product state. Skipping the
// empty terminal cleanup removes one upload and its matching deletion.
function applyEmptyTerminalCleanupRecoverySuccessor(repository, record) {
  const path =
    'runtime/tests/AgenticPrReview.Runtime.Tests/Host/Action/ActionHostCompositionTests.cs';
  const previous = '5beafd4f5885d0773da4e277122865331b5ae5d6b976fd5439aab836e3c6d2ec';
  const current = '95715524e6f0323313564b6f7c4208015665c0c0f1389ffc9c26378f07499ce4';
  const bytes = pinned(repository, path, current);
  const source = record.current_sources.find((row) => row.path === path);
  assert.equal(source.sha256, previous, path);
  source.sha256 = current;
  for (const row of record.current_owners.filter((entry) => entry.source === path)) {
    assert.equal(row.source_sha256, previous, row.method);
    row.source_sha256 = current;
    if (row.method === 'TrustedV2ContinuesWithCurrentPayloadAndRecoversHigherAttempt') {
      assert.equal(row.utf8_start, 30502);
      assert.equal(row.utf8_length, 8989);
      assert.equal(
        row.body_sha256,
        'f4dea39100417dc1f4b90b4d67d454f9638ee21a1f1dd5ef6a527f14992064eb',
      );
      row.body_sha256 = 'dc57fc680737ba4252bdcb56a673fa2b5a56c22aa6d104a147a1d89a94aed56e';
      const origin = record.original_methods.find((entry) => entry.current === identity(row));
      assert.equal(
        origin.original.body_sha256,
        'f4dea39100417dc1f4b90b4d67d454f9638ee21a1f1dd5ef6a527f14992064eb',
      );
      assert.equal(origin.disposition.kind, 'unchanged-body');
      origin.disposition = {
        kind: 'current-owner-revised',
        reason:
          'Higher-attempt recovery retains the same durable state, with one fewer upload and deletion because an empty cleanup needs no new record.',
        equivalence_claimed: false,
      };
      const revisions = new Map([
        [
          'Assert.Equal(continuationUploads + 5, store.UploadCalls)',
          'Assert.Equal(continuationUploads + 4, store.UploadCalls)',
        ],
        [
          'Assert.Equal(continuationDeletes + 9, store.DeleteCalls)',
          'Assert.Equal(continuationDeletes + 8, store.DeleteCalls)',
        ],
      ]);
      for (const assertion of origin.assertion_dispositions) {
        const revised = revisions.get(assertion.original_expression);
        if (revised !== undefined) {
          assertion.current_expression = revised;
          assertion.disposition = 'expression-revised-in-current-domain';
          revisions.delete(assertion.original_expression);
        }
      }
      assert.equal(revisions.size, 0, row.method);
    }
    assert.equal(
      sha(bytes.subarray(row.utf8_start, row.utf8_start + row.utf8_length)),
      row.body_sha256,
      row.method,
    );
  }
  for (const rollforward of record.source_rollforwards.filter((entry) => entry.path === path)) {
    assert.equal(rollforward.current_sha256, previous, path);
    rollforward.current_sha256 = current;
  }
  record.source_rollforwards.push({ path, original_sha256: previous, current_sha256: current });
}

// R7 extends this primary closure. Frozen S5 records and relationships retain
// their original meaning; every current override names an exact old body.
export function verifyR7AssertionSuccessor(repository) {
  const record = JSON.parse(
    pinned(repository, directory + 'r7-assertion-successor.json', r7Digest),
  );
  assert.equal(record.kind, 'apr-cr1-r7-assertion-successor-v1');
  assert.equal(record.owner_issue, 403);
  assert.equal(record.original_source_commit, '239efde4f4065b5ac414610e4a0413d53a54f6f7');
  assert.equal(record.sdk_context_import_qualified, false);
  assert.equal(record.source_identity_is_execution_qualification, false);
  assert.deepEqual(record.historical_counts, {
    original_native_mapping: 152,
    format_retirements: 5,
    s5_retired_scenarios: 31,
    s5_current_methods: 116,
  });
  applyCr2FixtureSuccessor(record);
  applyH1WorkflowResourceSuccessor(record);
  applySolus5ProjectSuccessor(record);
  applySelectedSolusProjectSuccessor(
    record,
    '1dbd29e577b65524b5a006d812769d7b2544bde6057c80c420ca746330436dc4',
    'dc9c470a3cf1ece2a77043842a89afdb8f7f14f1f06cb6ae5733bb5346054b18',
  );
  applySelectedSolusProjectSuccessor(
    record,
    'dc9c470a3cf1ece2a77043842a89afdb8f7f14f1f06cb6ae5733bb5346054b18',
    '549ccd81af089d9cf978354a992ceb6277e6d5869508c1daefdc5975e749d041',
  );
  const stateGolden = applySolus5StateGoldenSuccessor(repository, record);
  applySolusFormatRepairFixtureSuccessor(repository, record);
  const wideFixtures = readWideProviderFixtureSuccessors(repository);
  const providerFixtures = readProviderFixtureSuccessors(repository, wideFixtures);
  applySolusCapacityFixtureSuccessors(repository, record, providerFixtures);
  applyProviderFixtureSuccessors(record, providerFixtures);
  applyProviderFixtureSuccessors(record, wideFixtures);
  applyManagedDiagnosticSuccessor(record);
  applyTrustedProofFixtureSuccessors(record);
  applyEmptyTerminalCleanupFixtureSuccessor(repository, record);
  applyEmptyTerminalCleanupRecoverySuccessor(repository, record);
  for (const row of record.historical_records) pinned(repository, row.path, row.sha256);
  const sources = new Map();
  for (const row of record.current_sources) {
    assert.ok(!sources.has(row.path), row.path);
    sources.set(row.path, pinned(repository, row.path, row.sha256));
  }
  const retired = new Set();
  for (const row of record.retired_sources) {
    assert.ok(!retired.has(row.path) && !sources.has(row.path), row.path);
    assert.match(row.original_sha256, /^[0-9a-f]{64}$/u);
    assert.ok(row.reason.length > 80);
    if (row.disposition === 'relocated-live-value') {
      assert.ok(sources.has(row.relocated_to), row.path);
      assert.equal(sha(sources.get(row.relocated_to)), row.original_sha256, row.path);
    } else {
      assert.equal(row.disposition, 'native-source-retired', row.path);
      assert.equal(row.relocated_to, undefined, row.path);
    }
    assert.equal(existsSync(join(repository, row.path)), false, 'R7 retired source: ' + row.path);
    retired.add(row.path);
  }
  const owners = new Map();
  for (const row of [...record.current_owners, ...record.code_owners]) {
    const key = identity(row);
    assert.ok(!owners.has(key) && sources.has(row.source), key);
    const body = verifyBody(repository, row);
    for (const attribute of row.attributes ?? [])
      assert.ok(body.includes('[' + attribute + ']'), key);
    owners.set(key, { row, body });
  }
  const origins = new Map();
  for (const row of record.original_methods) {
    const key = identity(row.original);
    assert.ok(!origins.has(key), key);
    assert.match(row.original.body_sha256, /^[0-9a-f]{64}$/u);
    assert.ok(row.disposition.reason.length > 80, key);
    assert.equal(row.disposition.equivalence_claimed, false);
    const current = row.current === null ? null : owners.get(row.current);
    assert.ok(row.current === null || current, key);
    if (row.disposition.kind === 'unchanged-body') {
      assert.ok(current, key);
      assert.equal(current.row.body_sha256, row.original.body_sha256, key);
      assert.deepEqual(current.row.attributes, row.original.attributes, key);
    }
    assert.deepEqual(
      row.assertion_dispositions.map((item) => item.original_expression),
      row.original.assertions ?? [],
      key,
    );
    for (const item of row.assertion_dispositions) {
      assert.ok(typeof item.disposition === 'string' && item.disposition.length > 10, key);
      if (item.current_expression !== undefined) {
        assert.ok(current && current.body.includes(item.current_expression), key);
      } else {
        assert.ok(typeof item.reason === 'string' && item.reason.length > 20, key);
      }
    }
    for (const related of row.related_current_owners) assert.ok(owners.has(related), related);
    origins.set(key, row);
  }
  const rollforwards = new Map();
  for (const row of record.source_rollforwards) {
    const key = row.path + ':' + row.original_sha256;
    assert.ok(!rollforwards.has(key), key);
    if (row.current_sha256 === null) assert.ok(retired.has(row.path), row.path);
    else {
      assert.ok(sources.has(row.path), row.path);
      assert.equal(sha(sources.get(row.path)), row.current_sha256, row.path);
    }
    rollforwards.set(key, row);
  }
  const native = new Set();
  for (const row of record.current_native_sources) {
    const bytes = sources.get(row.path);
    assert.ok(bytes, row.path);
    assert.equal(sha(bytes), row.sha256, row.path);
    assert.deepEqual(attributed(bytes), row.methods, row.path);
    for (const method of row.methods) {
      const key = row.path + ':' + method;
      assert.ok(!native.has(key) && owners.has(key), key);
      native.add(key);
    }
  }
  assert.equal(native.size, record.current_native_methods);
  const scenarios = record.aot_scenario_dispositions;
  const historicalCases = read(
    repository,
    'runtime/tests/fixtures/agent/agent-loop/generic-negative-cases.txt',
  )
    .toString('utf8')
    .trim()
    .split('\n');
  assert.deepEqual(
    scenarios.map((row) => row.scenario),
    historicalCases,
  );
  for (const row of scenarios) {
    assert.equal(row.disposition, 'retired-native-cli-route');
    assert.equal(row.replacement_equivalence_claimed, false);
    assert.ok(row.reason.length > 80 && row.current_related_owners.length > 0);
  }
  return {
    record,
    sources,
    native,
    source(row) {
      const override = rollforwards.get(row.path + ':' + row.sha256);
      if (!override) return pinned(repository, row.path, row.sha256);
      return override.current_sha256 === null ? null : sources.get(row.path);
    },
    owner(row) {
      if (row.source === stateGolden.path && row.source_sha256 === stateGolden.original) {
        const body = stateGolden.predecessor.subarray(
          row.utf8_start,
          row.utf8_start + row.utf8_length,
        );
        assert.equal(sha(body), row.body_sha256, identity(row));
        const offset = stateGolden.bytes.indexOf(body);
        assert.ok(offset >= 0 && stateGolden.bytes.indexOf(body, offset + 1) < 0, identity(row));
        return {
          row: { ...row, source_sha256: stateGolden.current, utf8_start: offset },
          body: body.toString('utf8'),
          changed: false,
          preservedOriginal: true,
        };
      }
      if (row.source === qualificationProgram && row.source_sha256 === qualificationOriginal)
        return verifyV1QualificationOwner(sources.get(qualificationProgram), row);
      const origin = origins.get(identity(row));
      if (!origin) return { row, body: verifyBody(repository, row), changed: false };
      assert.equal(row.body_sha256, origin.original.body_sha256, identity(row));
      assert.equal(row.source_sha256, origin.original.source_sha256, identity(row));
      if (origin.current === null) return null;
      const current = owners.get(origin.current);
      return { ...current, changed: current.row.body_sha256 !== row.body_sha256 };
    },
  };
}

// The V1 artifact remains immutable historical evidence. Its supplied-object
// route validates that artifact only; it never labels deleted native tests live.
export function verifyAssertionDispositions(repository, supplied) {
  if (supplied === undefined) return verifyS5AssertionSuccessor(repository).currentNativeMethods;
  const original = JSON.parse(
    pinned(repository, directory + 'native-assertions.json', originalDigest),
  );
  assert.deepEqual(supplied, original);
  return original.assertions.length;
}

// One final closure replaces the intermediate per-batch source checkers. Every
// original row, assertion expression and variant remains in its frozen record.
// Source ownership is not execution qualification of an installed SDK archive.
export function verifyS5AssertionSuccessor(repository, supplied) {
  const original = JSON.parse(
    pinned(repository, directory + 'native-assertions.json', originalDigest),
  );
  const baseline = JSON.parse(
    pinned(repository, directory + 's5-original-method-identities.json', baselineDigest),
  );
  const protocol = JSON.parse(
    pinned(repository, directory + 's5-protocol-migrations.json', protocolDigest),
  );
  const expected = JSON.parse(
    pinned(repository, directory + 's5-assertion-successor.json', successorDigest),
  );
  const successor = supplied ?? expected;
  assert.deepEqual(successor, expected, 'closed S5 successor dispositions');
  assert.equal(protocol.kind, 'apr-cr1-s5-current-consumer-migrations-v7');
  assert.equal(protocol.owner_issue, 409);
  assert.equal(protocol.sdk_context_import_qualified, false);
  assert.equal(original.deletion_authorized, false);
  assert.equal(baseline.deletion_authorized, false);
  assert.equal(successor.original_deletion_authorized, false);
  assert.equal(successor.original_mapping_sha256, originalDigest);
  assert.equal(successor.baseline_method_identities_sha256, baselineDigest);
  for (const row of protocol.immutable_records) pinned(repository, row.path, row.sha256);
  const r7 = verifyR7AssertionSuccessor(repository);
  for (const row of protocol.oracles) r7.source(row);
  for (const row of protocol.removed_sources)
    assert.equal(existsSync(join(repository, row)), false, 'retired source: ' + row);
  for (const row of [...protocol.preserved_owners, ...protocol.generic_migration_owners]) {
    const current = r7.owner(row);
    if (current && (!current.changed || current.preservedOriginal)) {
      for (const expression of row.assertions ?? [])
        assert.ok(current.body.includes(expression), identity(row));
      for (const attribute of row.attributes ?? [])
        assert.ok(current.body.includes('[' + attribute + ']'), identity(row));
    }
  }
  assert.equal(
    protocol.supplementary_retirement_input_commit,
    '9527171f42dbee9503a3fd465cf28fc6926469f8',
  );
  for (const row of protocol.native_consumer_dispositions) {
    assert.ok(row.variant_attributes.length > 0 && row.original_assertions.length > 0);
    assert.ok(
      [
        'obsolete-format-retired',
        'migrated-generic-predicate',
        'mixed-format-and-generic',
      ].includes(row.disposition),
    );
    if (row.disposition === 'obsolete-format-retired') assert.equal(row.current_owner, undefined);
    else {
      assert.ok(
        protocol.generic_migration_owners.some(
          (owner) =>
            identity(owner) === identity(row.current_owner) &&
            owner.body_sha256 === row.current_owner.body_sha256,
        ),
      );
      r7.owner(row.current_owner);
    }
  }
  const originalById = new Map(original.assertions.map((row) => [identity(row), row]));
  const baselineById = new Map(baseline.assertions.map((row) => [identity(row), row]));
  assert.equal(originalById.size, 152);
  assert.equal(baselineById.size, 152);
  assert.equal(successor.assertions.length, 152);
  const formats = new Map(
    JSON.parse(read(repository, directory + 's5-format-retirements.json')).rows.map((row) => [
      identity(row),
      row,
    ]),
  );
  const migrations = new Map(protocol.rows.map((row) => [identity(row), row]));
  const scenarios = new Map(protocol.retired_consumers.map((row) => [identity(row), row]));
  assert.equal(formats.size, 5);
  assert.equal(migrations.size, 9);
  assert.equal(scenarios.size, 31);
  const actual = [],
    declared = [],
    all = [];
  const files = new Map();
  for (const row of successor.current_sources) {
    assert.ok(!files.has(row.path), row.path);
    const bytes = r7.source(row);
    assert.ok(bytes, row.path);
    files.set(row.path, bytes);
    actual.push(...attributed(bytes).map((name) => row.path + ':' + name));
  }
  const ranges = new Map();
  for (const row of successor.assertions) {
    const key = identity(row),
      old = originalById.get(key),
      origin = baselineById.get(key);
    assert.ok(old && origin, key);
    assert.equal(row.original_disposition, old.disposition);
    assert.equal(row.original_replacement, old.replacement);
    all.push(key);
    if (formats.has(key) || scenarios.has(key)) {
      const disposition = formats.get(key) ?? scenarios.get(key);
      assert.deepEqual(row.format_disposition ?? row.migration_disposition, disposition);
      assert.equal(disposition.original_body_sha256, origin.body_sha256);
      assert.equal(row.disposition, disposition.disposition);
      assert.equal(row.reason, disposition.reason);
      assert.equal(row.current, null);
      assert.ok(!actual.includes(key), key);
      continue;
    }
    if (migrations.has(key)) {
      const migration = migrations.get(key);
      assert.deepEqual(row.migration_disposition, migration);
      assert.equal(migration.original_body_sha256, origin.body_sha256);
      assert.equal(row.disposition, 'migrated');
      assert.equal(row.current.body_sha256, migration.current_body_sha256);
    } else {
      assert.equal(row.disposition, 'retained');
      assert.equal(row.current.body_sha256, origin.body_sha256, key);
    }
    assert.equal(row.current.source, row.source);
    assert.equal(row.current.method, row.method);
    assert.ok(files.has(row.source), key);
    const current = r7.owner({
      ...row.current,
      source_sha256: successor.current_sources.find((source) => source.path === row.source).sha256,
    });
    if (current === null) continue;
    assert.ok(attributed(Buffer.from(current.body)).includes(current.row.method), key);
    const sourceRanges = ranges.get(current.row.source) ?? [];
    sourceRanges.push([current.row.utf8_start, current.row.utf8_start + current.row.utf8_length]);
    ranges.set(current.row.source, sourceRanges);
    declared.push(identity(current.row));
  }
  for (const span of ranges.values()) {
    span.sort((a, b) => a[0] - b[0]);
    for (let index = 1; index < span.length; index++)
      assert.ok(span[index - 1][1] <= span[index][0]);
  }
  assert.equal(new Set(all).size, 152);
  assert.deepEqual(all.sort(), [...originalById.keys()].sort());
  assert.equal(new Set(actual).size, actual.length);
  assert.deepEqual(declared.sort(), actual.sort());
  assert.equal(actual.length, r7.record.current_native_methods);
  assert.deepEqual(actual, [...r7.native].sort());
  return {
    originalMethods: 152,
    currentNativeMethods: actual.length,
    authorizedDeletions: formats.size,
    migratedScenarios: scenarios.size,
  };
}
