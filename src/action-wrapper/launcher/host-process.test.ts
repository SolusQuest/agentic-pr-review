import { createHash } from 'node:crypto';
import {
  access,
  chmod,
  copyFile,
  mkdtemp,
  open,
  readFile,
  rename,
  rm,
  writeFile,
  type FileHandle,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';

import {
  closedChildEnvironment,
  encodeFrame,
  writePrivateLaunchFrame,
  HOST_CANCELLATION_RECONCILIATION_GRACE_MS,
  HOST_STDERR_CAPTURE_MAXIMUM_BYTES,
  HostProcessTerminationUnconfirmedError,
  readSingleFrame,
  readTrustedProofBudgetReceiptLines,
  readTrustedProofStderr,
  runHostProcess,
  runRepositoryTestOriginalRuntimeHostProcess,
  type RepositoryTestOriginalRuntimeHostProcessRequest,
  STATE_RECONCILIATION_DIAGNOSTIC_PREFIX,
} from './host-process.js';
import { verifyPreparedPayload } from './prepared-payload.js';

const roots: string[] = [];
const handles: FileHandle[] = [];
const githubBudgetReceipt =
  'APR_R4_E2P_GITHUB_REQUEST_BUDGET {"authenticated_rest_requests":180,"authenticated_rest_limit":256,"anonymous_codeload_requests":1,"anonymous_codeload_limit":1,"rejected_requests":0,"measurement_only":true,"invalid_remaining_header":false,"terminal_rate_limited":false,"low_remaining_guard":false,"remaining_tail_reserve":1,"host_head_source_rest":{"raw":180,"primary":180,"not_modified":0,"secondary_points":180,"permission":0,"primary_rate_limited":0,"secondary_rate_limited":0,"combined_rate_limited":0,"invalid_rate_headers":0,"remaining_tail_required":0},"host_other_github_rest":{"raw":0,"primary":0,"not_modified":0,"secondary_points":0,"permission":0,"primary_rate_limited":0,"secondary_rate_limited":0,"combined_rate_limited":0,"invalid_rate_headers":0,"remaining_tail_required":0}}\n';
const controlBudgetReceipt =
  'APR_R4_E2P_CONTROL_REQUEST_BUDGET {"consumed":9,"limit":64,"primary":9,"not_modified":0,"secondary_points":13,"mutation_count":1,"remaining_tail_required":0,"remaining_tail_reserve":1,"permission_denied":0,"primary_rate_limited":0,"secondary_rate_limited":0,"combined_rate_limited":0,"invalid_remaining_header":false,"measurement_only":true,"rate_limited":false}\n';
const finalGitHubBudgetReceipt = githubBudgetReceipt
  .replace('"measurement_only":true', '"measurement_only":false')
  .replace('"remaining_tail_reserve":1', '"remaining_tail_reserve":80');
const finalControlBudgetReceipt = controlBudgetReceipt
  .replace('"remaining_tail_reserve":1', '"remaining_tail_reserve":80')
  .replace('"measurement_only":true', '"measurement_only":false');
const reconciliationDiagnostic =
  STATE_RECONCILIATION_DIAGNOSTIC_PREFIX +
  '{"owner":"lineage_head","outcome":"committed","exact_readback":"matched","observations":3,"terminal":"target_absent","schedule_index":2}\n';

afterEach(async () => {
  await Promise.all(handles.splice(0).map(async (handle) => await handle.close()));
  await Promise.all(
    roots.splice(0).map(async (root) => await rm(root, { recursive: true, force: true })),
  );
});

describe('W1 private Host framing', () => {
  it('rejects fabricated repository-test fixture/phase before any runtime process probe', async () => {
    const request = {
      launchBytes: Buffer.from('x'),
      tree: {},
      fixture: {},
      context: {
        sourceCommit: '1'.repeat(40),
        sourceTree: '2'.repeat(40),
        workflowCommit: '3'.repeat(40),
        runId: 123,
        attempt: 1,
        archiveSha256: 'a'.repeat(64),
        receiptSha256: 'b'.repeat(64),
        assemblySha256: 'c'.repeat(64),
        repository: 'SolusQuest/agentic-pr-review-sandbox',
        job: 'review',
        workflowRef:
          'SolusQuest/agentic-pr-review-sandbox/.github/workflows/agentic-pr-review.yml@refs/heads/main',
        sourceRole: 'pr',
      },
      phase: 'bootstrap',
      tempRoot: '/nonexistent',
      trustedRuntimeRoot: '/nonexistent',
      workspace: '/nonexistent',
      signal: new AbortController().signal,
    } as unknown as RepositoryTestOriginalRuntimeHostProcessRequest;
    for (const changed of [{}, { fixture: JSON.parse('{}') }, { phase: 'caller-command' }]) {
      await expect(
        runRepositoryTestOriginalRuntimeHostProcess({
          ...request,
          ...changed,
        } as RepositoryTestOriginalRuntimeHostProcessRequest),
      ).rejects.toThrow(
        'phase' in changed
          ? 'wrapper_test_fixture_invalid'
          : 'wrapper_test_original_archive_invalid',
      );
    }
    expect(request.launchBytes).toEqual(Buffer.from('x'));
  });

  it('classifies original preview frame EOF and malformed bytes without changing framing', async () => {
    for (const [body, expected] of [
      [Buffer.alloc(0), 'absent'],
      [Buffer.from('private, non-frame text'), 'malformed'],
      [encodeFrame(Buffer.from('private frame')), 'valid'],
    ] as const) {
      const stream = new PassThrough();
      const observations: string[] = [];
      stream.end(body);
      const reading = readSingleFrame(stream, 32, (outcome) => {
        observations.push(outcome);
        throw new Error('broken diagnostic sink');
      });
      if (expected === 'valid')
        await expect(reading).resolves.toEqual(Buffer.from('private frame'));
      else await expect(reading).rejects.toThrow('wrapper_frame_invalid');
      expect(observations).toEqual([expected]);
    }
  });

  it('admits only canonical original preview stderr pairs with a fixed record cap', async () => {
    const stream = new PassThrough();
    stream.end(
      'APR_TEST_ORIGINAL_DIAGNOSTIC point=loader outcome=pass\n'.repeat(41) +
        'APR_TEST_ORIGINAL_DIAGNOSTIC point=source-role outcome=private\n',
    );
    const observed: string[][] = [];
    await expect(
      readTrustedProofStderr(stream, undefined, undefined, (point, outcome) => {
        observed.push([point, outcome]);
        throw new Error('broken diagnostic sink');
      }),
    ).resolves.toEqual({ budgetReceiptLines: [] });
    expect(observed).toEqual([
      ...Array.from({ length: 40 }, () => ['loader', 'pass']),
      ['child-diagnostics', 'limited'],
    ]);

    const privateText = new PassThrough();
    privateText.end(
      'APR_TEST_ORIGINAL_DIAGNOSTIC point=loader outcome=private\n' +
        'APR_TEST_ORIGINAL_DIAGNOSTIC point=loader outcome=pass bearer=private\n' +
        'secret in unstructured Host stderr\n',
    );
    const rejected: string[][] = [];
    await readTrustedProofStderr(privateText, undefined, undefined, (...values) =>
      rejected.push(values),
    );
    expect(rejected).toEqual([['child-diagnostics', 'not-observed']]);
  });

  it.each(
    [
      [
        ['managed-termination', 'resource-limit'],
        ['managed-attempt-accounting', 'complete'],
        ['managed-usage-accounting', 'partial'],
        ['managed-provider-attempts', 'known-positive'],
        ['managed-failure-diagnostic', 'present'],
        ['managed-candidate-stop', 'runtime-limit'],
        ['managed-runtime-reason', 'resource-limit'],
        ['managed-provider-limit', 'response-stream-body-bytes'],
        ['managed-provider-limit', 'unknown'],
      ],
      [
        ['managed-termination', 'not-started'],
        ['managed-attempt-accounting', 'complete'],
        ['managed-usage-accounting', 'complete'],
        ['managed-provider-attempts', 'known-zero'],
        ['managed-failure-diagnostic', 'absent'],
      ],
    ].map((expected) => ({ expected })),
  )('forwards only fixed completion diagnostics in order', async ({ expected }) => {
    const prefix = 'APR_TEST_ORIGINAL_DIAGNOSTIC point=';
    const stream = new PassThrough();
    stream.end(
      [
        prefix + 'managed-failure-diagnostic outcome=unknown',
        prefix + 'managed-candidate-stop outcome=resource-limit',
        prefix + 'managed-provider-limit outcome=',
        prefix + 'managed-provider-attempts outcome=3',
        prefix + 'managed-termination outcome=INVALID-RESULT',
        prefix + 'managed-runtime-reason outcome=failed bearer=private',
        'secret in unstructured Host stderr',
        ...expected.map(([point, outcome]) => prefix + point + ' outcome=' + outcome),
      ].join('\n') + '\n',
    );
    const observed: string[][] = [];
    await expect(
      readTrustedProofStderr(stream, undefined, undefined, (...values) => observed.push(values)),
    ).resolves.toEqual({ budgetReceiptLines: [] });
    expect(observed).toEqual([...expected, ['child-diagnostics', 'admitted']]);
  });

  it('retains the first review rejection and later closure records at maximum preview width', async () => {
    const stages = [
      'loader',
      'host-setup',
      'host-revalidate-before',
      'host-launch-contract',
      'source-role',
    ].flatMap((point) => [
      [point, 'start'],
      [point, 'pass'],
    ]);
    const admission = ['workflow-run', 'workflow-source', 'workflow-pull'].flatMap((point) => [
      [point, 'start'],
      [point, 'pass'],
    ]);
    const tail = [
      ['observation-extract', 'start'],
      ['observation-extract', 'absent'],
      ['host-revalidate-after', 'start'],
      ['host-revalidate-after', 'pass'],
      ['observation-write', 'start'],
      ['observation-write', 'pass'],
    ];
    for (const rejection of ['candidate-final-schema', 'receipt-submission', 'unavailable']) {
      const expected = [
        ...stages,
        ['managed-composition', 'start'],
        ...admission,
        ['managed-composition', 'pass'],
        ['managed-result', 'agent'],
        ['managed-review-rejection', rejection],
        ['managed-resource-evidence', 'w32-a64-i63-fcorrection-pn-cy-tcanonical'],
        ['managed-termination', 'review-completed'],
        ['managed-attempt-accounting', 'complete'],
        ['managed-usage-accounting', 'complete'],
        ['managed-provider-attempts', 'known-positive'],
        ['managed-failure-diagnostic', 'present'],
        ['managed-candidate-stop', 'completed'],
        ['managed-runtime-reason', 'completed'],
        ...Array.from({ length: 6 }, () => ['managed-provider-limit', 'unknown']),
        ...tail,
      ];
      expect(expected).toHaveLength(40);
      const stream = new PassThrough();
      const fixedLine = ([point, outcome]: string[]) =>
        'APR_TEST_ORIGINAL_DIAGNOSTIC point=' + point + ' outcome=' + outcome + '\n';
      stream.end(
        fixedLine(['managed-review-rejection', 'review-completed']) +
          fixedLine(['managed-review-rejection', 'receipt-submission id=private']) +
          fixedLine(['managed-review-rejection', '']) +
          fixedLine(['managed-resource-evidence', 'w33-a64-i63-fcorrection-pn-cy-tcanonical']) +
          fixedLine(['managed-resource-evidence', 'w32-a65-i64-fcorrection-pn-cy-tcanonical']) +
          fixedLine(['managed-resource-evidence', 'w03-a6-i5-fcorrection-pn-cy-tcanonical']) +
          fixedLine(['managed-resource-evidence', 'w6-a6-i5-fprivate-pn-cy-tcanonical']) +
          fixedLine([
            'managed-resource-evidence',
            'w6-a6-i5-fcorrection-pn-cy-tcanonical id=private',
          ]) +
          expected.map(fixedLine).join(''),
      );
      const observed: string[][] = [];
      await expect(
        readTrustedProofStderr(stream, undefined, undefined, (...values) => observed.push(values)),
      ).resolves.toEqual({ budgetReceiptLines: [] });
      expect(observed).toEqual([...expected, ['child-diagnostics', 'admitted']]);
    }
  });

  it('reserves one bounded original preview state observation and rejects unknown labels', async () => {
    const state = (outcome: string) =>
      `APR_TEST_ORIGINAL_DIAGNOSTIC point=managed-state-conflict outcome=${outcome}\n`;
    for (const [tail, expected] of [
      [state('lineage-inventory--incomplete'), true],
      [state('state-selection--incompatible'), true],
      [state('recovery-inventory--denied'), true],
      [state('candidate-persistence--retention-failed'), true],
      [state('acceptance-evidence--conflict'), true],
      [state('intent-anchor--outcome-unknown'), true],
      [state('intent-cleanup-target-unconfirmed--still-listed'), true],
      [state('intent-cleanup-record-delete--census-incomplete'), true],
      [state('anchored-selection--conflict'), true],
      [state('intent-cleanup-target-unconfirmed--still-listed raw=private'), false],
      [state('acceptance-recovery--conflict raw=private'), false],
      [state('sticky-readback--conflict bearer=secret'), false],
      [state('private--conflict'), false],
      [state('state-selection--alien'), false],
      [state('locator--conflict') + state('locator--conflict'), false],
    ] as const) {
      const stream = new PassThrough();
      const observed: string[][] = [];
      stream.end('APR_TEST_ORIGINAL_DIAGNOSTIC point=loader outcome=pass\n'.repeat(41) + tail);
      await expect(
        readTrustedProofStderr(stream, undefined, undefined, (...record) => {
          observed.push(record);
          throw new Error('diagnostic sink failure');
        }),
      ).resolves.toEqual({ budgetReceiptLines: [] });
      expect(observed.filter(([point]) => point === 'managed-state-conflict')).toHaveLength(
        expected ? 1 : 0,
      );
      expect(observed.filter(([point]) => point === 'loader')).toHaveLength(expected ? 39 : 40);
      expect(observed.at(-1)).toEqual(['child-diagnostics', 'limited']);
    }
  });

  it('reserves the terminal slot for one fixed reconciliation outcome', async () => {
    const reconciliation = (outcome: string) =>
      `APR_TEST_ORIGINAL_DIAGNOSTIC point=managed-reconciliation outcome=${outcome}\n`;
    const fixed = 'acceptance-prepare--locator-final-readback--unavailable';
    const nativeState =
      'APR_TEST_ORIGINAL_DIAGNOSTIC point=managed-state-conflict outcome=locator--conflict\n';
    for (const [tail, expected] of [
      [reconciliation(fixed), fixed],
      [
        reconciliation('publication-result-cleanup--locator-selection--incomplete'),
        'publication-result-cleanup--locator-selection--incomplete',
      ],
      [
        reconciliation('recovery-cleanup--cleanup-marker-readback--unavailable'),
        'recovery-cleanup--cleanup-marker-readback--unavailable',
      ],
      [
        reconciliation('publication-result-cleanup--cleanup-inventory--census-unstable'),
        'publication-result-cleanup--cleanup-inventory--census-unstable',
      ],
      [
        reconciliation('acceptance-receipt--receipt-observation--finalization-deadline'),
        'acceptance-receipt--receipt-observation--finalization-deadline',
      ],
      [
        reconciliation('acceptance-receipt--receipt-observation--host-deadline'),
        'acceptance-receipt--receipt-observation--host-deadline',
      ],
      [
        reconciliation('acceptance-exact-head--exact-head-transport--none'),
        'acceptance-exact-head--exact-head-transport--none',
      ],
      [reconciliation('owned-exception--no-detail--none'), 'owned-exception--no-detail--none'],
      [reconciliation('state-setup--no-detail--none'), 'state-setup--no-detail--none'],
      [
        reconciliation('restored-selection--no-detail--none'),
        'restored-selection--no-detail--none',
      ],
      [
        reconciliation('restored-claim--restored-claim-persistence--census-unstable'),
        'restored-claim--restored-claim-persistence--census-unstable',
      ],
      [reconciliation(fixed) + reconciliation(fixed), undefined],
      [reconciliation(fixed) + nativeState, undefined],
      [reconciliation(fixed + ' id=private'), undefined],
      [reconciliation('acceptance-prepare--private--unavailable'), undefined],
      [reconciliation('acceptance-prepare--locator-final-readback--secret'), undefined],
    ] as const) {
      const stream = new PassThrough();
      const observed: string[][] = [];
      stream.end('APR_TEST_ORIGINAL_DIAGNOSTIC point=loader outcome=pass\n'.repeat(41) + tail);
      await expect(
        readTrustedProofStderr(stream, undefined, undefined, (...record) => observed.push(record)),
      ).resolves.toEqual({ budgetReceiptLines: [] });
      expect(observed.filter(([point]) => point === 'managed-reconciliation')).toEqual(
        expected ? [['managed-reconciliation', expected]] : [],
      );
      expect(observed.filter(([point]) => point === 'loader')).toHaveLength(expected ? 39 : 40);
      expect(observed.at(-1)).toEqual(['child-diagnostics', 'limited']);
    }
  });

  it('reads exactly one declared frame across fragmented chunks', async () => {
    const stream = new PassThrough();
    const reading = readSingleFrame(stream, 32);
    for (const byte of encodeFrame(Buffer.from('result'))) stream.write(Buffer.of(byte));
    stream.end();
    await expect(reading).resolves.toEqual(Buffer.from('result'));
  });

  it.each([
    Buffer.alloc(0),
    Buffer.alloc(3),
    Buffer.alloc(4),
    Buffer.concat([encodeFrame(Buffer.from('x')), Buffer.of(0x20)]),
  ])('rejects zero, truncated, or out-of-frame bytes', async (bytes) => {
    const stream = new PassThrough();
    stream.end(bytes);
    await expect(readSingleFrame(stream, 32)).rejects.toThrow('wrapper_frame_invalid');
  });

  it.each([0, 33])(
    'rejects declared length %s without waiting for a live stream to end',
    async (length) => {
      const stream = new PassThrough();
      const reading = readSingleFrame(stream, 32);
      let rejected = false;
      void reading.catch(() => {
        rejected = true;
      });
      const header = Buffer.alloc(4);
      header.writeUInt32BE(length);
      try {
        stream.write(header);
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(rejected).toBe(true);
      } finally {
        stream.end();
        await reading.catch(() => {});
      }
    },
  );

  it('constructs a closed temp-only child environment without ambient leakage', () => {
    process.env.R4_AMBIENT_SECRET_CANARY = 'must-not-cross';
    expect(closedChildEnvironment('/tmp/apr-private')).toEqual({
      TMPDIR: '/tmp/apr-private',
      NO_COLOR: '1',
      DOTNET_NOLOGO: '1',
      DOTNET_CLI_TELEMETRY_OPTOUT: '1',
    });
    expect(closedChildEnvironment('/tmp/apr-private')).not.toHaveProperty(
      'R4_AMBIENT_SECRET_CANARY',
    );
    delete process.env.R4_AMBIENT_SECRET_CANARY;
  });

  it('forwards only the verified profile to a protected child', () => {
    expect(closedChildEnvironment('/tmp/apr-private', 'measurement')).toEqual({
      TMPDIR: '/tmp/apr-private',
      NO_COLOR: '1',
      DOTNET_NOLOGO: '1',
      DOTNET_CLI_TELEMETRY_OPTOUT: '1',
      AGENTIC_PR_REVIEW_R4_REQUEST_BUDGET_PROFILE: 'measurement',
    });
    expect(closedChildEnvironment('/tmp/apr-private', 'final-bootstrap')).toHaveProperty(
      'AGENTIC_PR_REVIEW_R4_REQUEST_BUDGET_PROFILE',
      'final-bootstrap',
    );
  });

  it('keeps the production cancellation grace beyond the complete S2 operation bound', () => {
    expect(HOST_CANCELLATION_RECONCILIATION_GRACE_MS).toBeGreaterThan(120_000);
  });

  it('admits only canonical proof-budget records from otherwise private Host stderr', async () => {
    const stream = new PassThrough();
    const reading = readTrustedProofBudgetReceiptLines(stream, 'measurement');
    stream.end(
      `private-provider-canary\n${controlBudgetReceipt}${githubBudgetReceipt}private-tail\n`,
    );

    await expect(reading).resolves.toEqual([githubBudgetReceipt, controlBudgetReceipt]);
  });

  it('admits one canonical safe reconciliation diagnostic independently of budget receipts', async () => {
    const stream = new PassThrough();
    const reading = readTrustedProofStderr(stream, 'measurement');
    stream.end(
      `private-provider-canary\n${controlBudgetReceipt}${reconciliationDiagnostic}${githubBudgetReceipt}`,
    );

    await expect(reading).resolves.toEqual({
      budgetReceiptLines: [githubBudgetReceipt, controlBudgetReceipt],
      stateReconciliationDiagnosticLine: reconciliationDiagnostic,
    });
  });

  it.each(['incomplete', 'census_unstable', 'finalization_deadline', 'host_deadline'])(
    'preserves the %s reconciliation terminal',
    async (terminal) => {
      const diagnostic = reconciliationDiagnostic.replace(
        '"terminal":"target_absent"',
        `"terminal":"${terminal}"`,
      );
      const stream = new PassThrough();
      const reading = readTrustedProofStderr(stream, 'measurement');
      stream.end(`${githubBudgetReceipt}${controlBudgetReceipt}${diagnostic}`);

      await expect(reading).resolves.toEqual({
        budgetReceiptLines: [githubBudgetReceipt, controlBudgetReceipt],
        stateReconciliationDiagnosticLine: diagnostic,
      });
    },
  );

  it.each([
    reconciliationDiagnostic + reconciliationDiagnostic,
    reconciliationDiagnostic.replace('"owner":"lineage_head"', '"owner":"unknown"'),
    reconciliationDiagnostic.replace('"observations":3', '"observations":33'),
    reconciliationDiagnostic.replace('"schedule_index":2', '"schedule_index":3'),
    reconciliationDiagnostic.replace('"terminal":"target_absent"', '"secret":"canary"'),
  ])('suppresses duplicate or malformed reconciliation diagnostics', async (diagnostic) => {
    const stream = new PassThrough();
    const reading = readTrustedProofStderr(stream, 'measurement');
    stream.end(`${githubBudgetReceipt}${controlBudgetReceipt}${diagnostic}`);

    await expect(reading).resolves.toEqual({
      budgetReceiptLines: [githubBudgetReceipt, controlBudgetReceipt],
    });
  });

  it('suppresses the reconciliation diagnostic without the verified profile capability', async () => {
    const stream = new PassThrough();
    const reading = readTrustedProofStderr(stream, undefined);
    stream.end(reconciliationDiagnostic);
    await expect(reading).resolves.toEqual({ budgetReceiptLines: [] });
  });

  it('never admits Host stderr receipts without the verified profile capability', async () => {
    const stream = new PassThrough();
    const reading = readTrustedProofBudgetReceiptLines(stream, undefined);
    stream.end(`${githubBudgetReceipt}${controlBudgetReceipt}`);
    await expect(reading).resolves.toEqual([]);
    expect(stream.readableLength).toBe(0);
  });

  it('admits a final receipt only under the verified final profile', async () => {
    const stream = new PassThrough();
    const reading = readTrustedProofBudgetReceiptLines(stream, 'final-bootstrap');
    stream.end(`${finalControlBudgetReceipt}${finalGitHubBudgetReceipt}`);
    await expect(reading).resolves.toEqual([finalGitHubBudgetReceipt, finalControlBudgetReceipt]);
  });

  it.each([
    finalGitHubBudgetReceipt.replace(
      '"authenticated_rest_limit":256',
      '"authenticated_rest_limit":257',
    ) + finalControlBudgetReceipt,
    finalGitHubBudgetReceipt + finalControlBudgetReceipt.replace('"limit":64', '"limit":63'),
    finalGitHubBudgetReceipt.replace('"measurement_only":false', '"measurement_only":true') +
      finalControlBudgetReceipt,
    finalGitHubBudgetReceipt.replace('"remaining_tail_reserve":80', '"remaining_tail_reserve":79') +
      finalControlBudgetReceipt,
    finalGitHubBudgetReceipt.replace(
      '"remaining_tail_required":0}',
      '"remaining_tail_required":1}',
    ) + finalControlBudgetReceipt,
    finalGitHubBudgetReceipt.replace(
      '"remaining_tail_required":0}}',
      '"remaining_tail_required":1}}',
    ) + finalControlBudgetReceipt,
    finalGitHubBudgetReceipt +
      finalControlBudgetReceipt.replace(
        '"remaining_tail_required":0',
        '"remaining_tail_required":1',
      ),
    finalGitHubBudgetReceipt +
      finalControlBudgetReceipt.replace('"measurement_only":false', '"measurement_only":true'),
  ])('rejects mismatched final cap, tail, reserve, or measurement receipts', async (body) => {
    const stream = new PassThrough();
    const reading = readTrustedProofBudgetReceiptLines(stream, 'final-bootstrap');
    stream.end(body);
    await expect(reading).resolves.toEqual([]);
  });

  it.each([
    githubBudgetReceipt,
    githubBudgetReceipt + githubBudgetReceipt + controlBudgetReceipt,
    githubBudgetReceipt.replace(
      '"authenticated_rest_limit":256',
      '"authenticated_rest_limit":257',
    ) + controlBudgetReceipt,
    githubBudgetReceipt.replace(
      '"invalid_remaining_header":false',
      '"invalid_remaining_header":true',
    ) + controlBudgetReceipt,
    githubBudgetReceipt.replace('"secondary_points":180', '"secondary_points":179') +
      controlBudgetReceipt,
    githubBudgetReceipt.replace('"terminal_rate_limited":false', '"terminal_rate_limited":true') +
      controlBudgetReceipt,
    githubBudgetReceipt.replace('"remaining_tail_reserve":1', '"remaining_tail_reserve":0') +
      controlBudgetReceipt,
    githubBudgetReceipt.replace('"raw":180', '"raw":179') + controlBudgetReceipt,
    githubBudgetReceipt.replace(',"primary_rate_limited":0', '') + controlBudgetReceipt,
    githubBudgetReceipt.replace('"primary_rate_limited":0', '"primary_rate_limited":1') +
      controlBudgetReceipt,
    githubBudgetReceipt.replace(
      '"remaining_tail_required":0}',
      '"remaining_tail_required":0,"unexpected":0}',
    ) + controlBudgetReceipt,
    githubBudgetReceipt +
      controlBudgetReceipt.replace('"measurement_only":true', '"measurement_only":false'),
    githubBudgetReceipt + controlBudgetReceipt.replace(',"primary_rate_limited":0', ''),
    githubBudgetReceipt +
      controlBudgetReceipt.replace('"primary_rate_limited":0', '"primary_rate_limited":1'),
    githubBudgetReceipt +
      controlBudgetReceipt.replace('"rate_limited":false', '"rate_limited":true'),
    githubBudgetReceipt +
      controlBudgetReceipt.replace(
        '"measurement_only":true',
        '"measurement_only":true,"unexpected":0',
      ),
    githubBudgetReceipt +
      controlBudgetReceipt.replace('"secondary_points":13', '"secondary_points":12'),
    githubBudgetReceipt +
      controlBudgetReceipt.replace('"remaining_tail_required":0', '"remaining_tail_required":1'),
    'APR_R4_E2P_GITHUB_REQUEST_BUDGET {malformed}\n' + controlBudgetReceipt,
    'x'.repeat(HOST_STDERR_CAPTURE_MAXIMUM_BYTES + 1) + githubBudgetReceipt + controlBudgetReceipt,
  ])(
    'suppresses incomplete, duplicate, malformed, or oversized Host stderr receipts',
    async (body) => {
      const stream = new PassThrough();
      const reading = readTrustedProofBudgetReceiptLines(stream, 'measurement');
      stream.end(body);
      await expect(reading).resolves.toEqual([]);
    },
  );
});

describe.runIf(process.platform === 'linux')('W1 real private Host process', () => {
  it('forwards the protected measurement profile and no other ambient environment', async () => {
    const root = await fixtureRoot();
    const script = await executable(
      root,
      `
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
// The restricted Linux runtime can add its own disabled-io_uring marker.
// closedChildEnvironment is tested separately for exact inherited keys.
if (process.env.UV_USE_IO_URING === '0') delete process.env.UV_USE_IO_URING;
const expectedEnv = ['AGENTIC_PR_REVIEW_R4_REQUEST_BUDGET_PROFILE','DOTNET_CLI_TELEMETRY_OPTOUT','DOTNET_NOLOGO','NO_COLOR','TMPDIR'];
if (JSON.stringify(Object.keys(process.env).sort()) !== JSON.stringify(expectedEnv)) process.exit(9);
if (process.env.AGENTIC_PR_REVIEW_R4_REQUEST_BUDGET_PROFILE !== 'measurement') process.exit(10);
const body = Buffer.from('{"protected":true}');
const output = Buffer.alloc(4 + body.length);
output.writeUInt32BE(body.length, 0);
body.copy(output, 4);
process.stdout.write(output);
`,
    );
    process.env.R4_AMBIENT_SECRET_CANARY = 'must-not-cross';
    try {
      const result = await runHostProcess({
        executableHandle: await opened(script),
        launchBytes: Buffer.from('{}'),
        tempRoot: root,
        signal: new AbortController().signal,
        requestBudgetProfile: 'measurement',
      });
      expect(result).toMatchObject({
        exitCode: 0,
        completionBytes: Buffer.from('{"protected":true}'),
      });
    } finally {
      delete process.env.R4_AMBIENT_SECRET_CANARY;
    }
  });

  it('launches one verified executable with no args, closed environment, and exact exit', async () => {
    const root = await fixtureRoot();
    const script = await executable(
      root,
      `
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const frame = Buffer.concat(chunks);
const size = frame.readUInt32BE(0);
const launch = JSON.parse(frame.subarray(4, 4 + size).toString('utf8'));
// Account only for this runtime-generated fixed marker, never an ambient value.
if (process.env.UV_USE_IO_URING === '0') delete process.env.UV_USE_IO_URING;
const expectedEnv = ['DOTNET_CLI_TELEMETRY_OPTOUT','DOTNET_NOLOGO','NO_COLOR','TMPDIR'];
if (process.argv.length !== 2 || JSON.stringify(Object.keys(process.env).sort()) !== JSON.stringify(expectedEnv)) process.exit(9);
const completion = { protocol: 'apr.cli.result.cr2', build_discriminator: launch.build_discriminator,
  process_exit_code: 0, outputs: { status: 'reviewed' }, summary: 'Status: reviewed', annotations: [] };
const body = Buffer.from(JSON.stringify(completion));
const output = Buffer.alloc(4 + body.length);
output.writeUInt32BE(body.length, 0);
body.copy(output, 4);
process.stdout.write(output);
`,
    );
    const result = await runHostProcess({
      executableHandle: await opened(script),
      launchBytes: Buffer.from(JSON.stringify({ build_discriminator: 'r4-h1' })),
      tempRoot: root,
      signal: new AbortController().signal,
    });
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.completionBytes.toString('utf8')).outputs.status).toBe('reviewed');
  });

  it('forwards cancellation once and does not hang on a live child', async () => {
    const root = await fixtureRoot();
    const script = await executable(
      root,
      `
process.stdin.resume();
process.on('SIGTERM', () => process.exit(1));
setInterval(() => {}, 1000);
`,
    );
    const controller = new AbortController();
    const running = runHostProcess({
      executableHandle: await opened(script),
      launchBytes: Buffer.from('{}'),
      tempRoot: root,
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(), 30);
    await expect(running).rejects.toThrow('wrapper_host_process_failed');
  });

  it('allows a Host to reconcile beyond the retired two-second grace', async () => {
    const root = await fixtureRoot();
    const ready = path.join(root, 'ready');
    const script = await executable(
      root,
      `
const { writeFileSync } = require('node:fs');
process.stdin.resume();
process.on('SIGTERM', () => {
  setTimeout(() => {
    const body = Buffer.from('{"reconciled":true}');
    const output = Buffer.alloc(4 + body.length);
    output.writeUInt32BE(body.length, 0);
    body.copy(output, 4);
    process.stdout.write(output, () => process.exit(0));
  }, 2100);
});
writeFileSync(${JSON.stringify(ready)}, 'ready');
setInterval(() => {}, 1000);
`,
    );
    const controller = new AbortController();
    const started = Date.now();
    const running = runHostProcess({
      executableHandle: await opened(script),
      launchBytes: Buffer.from('{}'),
      tempRoot: root,
      signal: controller.signal,
    });
    await waitForFile(ready);
    controller.abort();
    await expect(running).resolves.toMatchObject({
      completionBytes: Buffer.from('{"reconciled":true}'),
      exitCode: 0,
    });
    expect(Date.now() - started).toBeGreaterThan(2_000);
  });

  it('fails boundedly when final kill cannot prove close because a descendant retains stdout', async () => {
    const root = await fixtureRoot();
    const ready = path.join(root, 'ready');
    const script = await executable(
      root,
      `
const { spawn } = require('node:child_process');
const { writeFileSync } = require('node:fs');
spawn(process.execPath, ['-e', 'setTimeout(() => process.exit(0), 1000)'], {
  stdio: ['ignore', process.stdout, 'ignore']
});
process.stdin.resume();
process.on('SIGTERM', () => {});
writeFileSync(${JSON.stringify(ready)}, 'ready');
setInterval(() => {}, 1000);
`,
    );
    const controller = new AbortController();
    const started = Date.now();
    const running = runHostProcess({
      executableHandle: await opened(script),
      launchBytes: Buffer.from('{}'),
      tempRoot: root,
      signal: controller.signal,
      cancellationKillGraceMs: 20,
      postKillCloseGraceMs: 30,
    });
    await waitForFile(ready);
    controller.abort();
    await expect(running).rejects.toBeInstanceOf(HostProcessTerminationUnconfirmedError);
    expect(Date.now() - started).toBeLessThan(500);
  });

  it('executes the verified opened identity after the admitted pathname is replaced', async () => {
    const root = await fixtureRoot();
    const script = await copiedExecutable(root, '/usr/bin/cat', 'verified-host');
    const replacement = await copiedExecutable(root, '/usr/bin/false', 'replacement-host');
    const bytes = await readFile(script);
    const prepared = await verifyPreparedPayload({
      trustedRoot: root,
      executableRelativePath: path.basename(script),
      payloadSha256: createHash('sha256').update(bytes).digest('hex'),
      actionSourceSha: 'a'.repeat(40),
      buildDiscriminator: 'r4-h1',
      wrapperBuildDiscriminator: 'r4-h1',
    });
    handles.push(prepared.executableHandle);
    await rename(replacement, script);
    const launchBytes = Buffer.from('{"identity":"verified"}');

    const result = await runHostProcess({
      executableHandle: prepared.executableHandle,
      launchBytes,
      tempRoot: root,
      signal: new AbortController().signal,
    });

    expect(result).toEqual({
      completionBytes: launchBytes,
      exitCode: 0,
      trustedProofBudgetReceiptLines: [],
    });
  });
});

async function fixtureRoot(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), 'apr-w1-process-'));
  roots.push(root);
  return root;
}

async function executable(root: string, body: string, name = 'host-fixture'): Promise<string> {
  const script = path.join(root, name);
  await writeFile(script, `#!${process.execPath}\n${body}`);
  await chmod(script, 0o700);
  return script;
}

async function opened(executablePath: string): Promise<FileHandle> {
  const handle = await open(executablePath, 'r');
  handles.push(handle);
  return handle;
}

async function copiedExecutable(root: string, source: string, name: string): Promise<string> {
  const target = path.join(root, name);
  await copyFile(source, target);
  await chmod(target, 0o700);
  return target;
}

async function waitForFile(filePath: string): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    try {
      await access(filePath);
      return;
    } catch {
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
    }
  }
  throw new Error('fixture_not_ready');
}

describe('private launch frame ownership', () => {
  it.each(['success', 'write-error', 'end-error'] as const)(
    'retains bytes until the actual write callback settles: %s',
    async (mode) => {
      let frame!: Buffer;
      let settle!: (error?: Error | null) => void;
      const stream = new Writable({
        write(chunk: Buffer, _encoding, callback) {
          frame = chunk;
          settle = callback;
        },
      });
      if (mode === 'end-error')
        stream.end = () => {
          throw new Error('end');
        };
      const source = Buffer.from('PRIVATE_LAUNCH_BYTES');
      const writing = writePrivateLaunchFrame(stream, source);
      const rejection = mode === 'success' ? undefined : expect(writing).rejects.toThrow();
      await Promise.resolve();
      expect(frame.subarray(4).equals(source)).toBe(true);
      if (mode === 'end-error') await rejection;
      // Even a caller that has stopped waiting must leave the admitted write intact.
      expect(frame.subarray(4).equals(source)).toBe(true);
      settle(mode === 'write-error' ? new Error('write') : undefined);
      if (mode === 'end-error') stream.destroy();
      if (rejection) await rejection;
      else await writing;
      expect(frame.every((byte) => byte === 0)).toBe(true);
      expect(source.toString()).toBe('PRIVATE_LAUNCH_BYTES');
    },
  );

  it('clears a frame rejected synchronously by write', async () => {
    const stream = new Writable({
      write(_chunk, _encoding, callback) {
        callback();
      },
    });
    let frame!: Buffer;
    stream.write = (chunk: Uint8Array) => {
      frame = chunk as Buffer;
      throw new Error('write');
    };
    await expect(writePrivateLaunchFrame(stream, Buffer.from('PRIVATE'))).rejects.toThrow('write');
    expect(frame.every((byte) => byte === 0)).toBe(true);
  });
});
