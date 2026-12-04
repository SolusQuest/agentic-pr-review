import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import {
  generateActionBundle,
  generatePreparationBundle,
  generateSdkUploadBundle,
} from '../../scripts/build-action.mjs';
import { canonicalJson } from '../../scripts/release/build-payload.format.mjs';

const root = '.github/actions/agentic-pr-review';
test('binds the independently approved original canonical map and payload identity', () => {
  const bytes = readFileSync(`${root}/payload-map.json`);
  expect(createHash('sha256').update(bytes).digest('hex')).toBe(
    '5a0dcd97a36b494e3b594a04f884fe0f639ef229c32b9439bbfd63508b1a8e1c',
  );
  const map = JSON.parse(bytes.toString());
  expect(bytes.toString()).toBe(canonicalJson(map));
  expect(map).toMatchObject({
    repository: 'SolusQuest/agentic-pr-review',
    tag: 'payload-v0.2.0-internal.24',
    builder: {
      workflowCommit: 'ad52937ea9008ceaa64ebc09452b6b5b6dfb3727',
      workflowPath: '.github/workflows/release.yml',
    },
    payload: {
      archiveName: 'agentic-pr-review-v0.2.0-internal.24-linux-x64-managed.tar.gz',
      archiveSha256: '815f6aa965aaa529dbe23d7334fa98c319a5048e119b981cc88a4cbfa837abbb',
      archiveSize: 1945964,
      identity: {
        sourceCommit: 'ad52937ea9008ceaa64ebc09452b6b5b6dfb3727',
        releaseVersion: 'v0.2.0-internal.24',
      },
    },
  });
});
test('reproduces current bundles and preserves the original publication byte comparison', async () => {
  const published = 'cdf77848105faaad0913d9ab6ad4e65b60d5d8fb';
  const history = (name: string, commit = '5207bf8058b3d1301c0a6e805e7f21334832223e') =>
    execFileSync('git', ['--no-replace-objects', 'show', `${commit}:${root}/${name}`], {
      maxBuffer: 9 * 1024 * 1024,
    });
  const generated = [
    await generateActionBundle(process.cwd()),
    await generateSdkUploadBundle(process.cwd()),
    await generatePreparationBundle(process.cwd()),
    await generatePreparationBundle(process.cwd(), true),
  ];
  const names = ['index.js', 'sdk-upload.js', 'prepare.js', 'cleanup.js'];
  for (let i = 0; i < names.length; i++) {
    const name = `internal/dist/${names[i]}`;
    const checked = readFileSync(`${root}/${name}`);
    expect(checked.equals(generated[i].bytes), name).toBe(true);
    // First-candidate preservation is a historical claim. Current source fixes
    // must reproduce their own bundles, not remain executable-identical forever.
    const original = history(name, published);
    const before = history(name);
    const marker = Buffer.from(
      names[i] === 'sdk-upload.js'
        ? '// SDK source inventory sha256: '
        : '// Action source inventory sha256: ',
    );
    expect(original.lastIndexOf(marker), name).toBeGreaterThanOrEqual(0);
    expect(before.lastIndexOf(marker), name).toBeGreaterThanOrEqual(0);
    expect(
      original
        .subarray(0, original.lastIndexOf(marker))
        .equals(before.subarray(0, before.lastIndexOf(marker))),
      name,
    ).toBe(true);
    expect(original.equals(before), name).toBe(false);
  }
  // The published metadata comparison stays historical. The current outer
  // composite is checked separately by dist:check as its step environment evolves.
  for (const name of ['action.yml', 'internal/action.yml', 'internal/prepare/action.yml'])
    expect(history(name, published)).toEqual(history(name));
  for (const name of ['internal/action.yml', 'internal/prepare/action.yml'])
    expect(readFileSync(`${root}/${name}`)).toEqual(history(name));
}, 15000);
