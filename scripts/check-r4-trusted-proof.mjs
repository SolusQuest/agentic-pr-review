import crypto from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import Ajv from 'ajv';
import { parseDocument } from 'yaml';
import { extractPreflight } from './check-r4-e2p-preflight.mjs';
import { verifySealedReceipt } from './check-r4-e2p-receipt.mjs';
import { verifySealedReceiptV2 } from './check-r4-e2p-receipt-v2.mjs';
import { generateCleanupPlan, projectTrustedProofEvidence } from './r4-trusted-proof-contract.mjs';
import { verifyWorkflow as verifyRuntimeCiWorkflow } from './verify-runtime-ci-workflow.mjs';
import { verifyCandidateWorkflow } from './release/candidate.mjs';
import { validateCr2HostedArtifactWorkflow } from './cr2-hosted-artifact-workflow.mjs';

const repositoryRoot = path.resolve(import.meta.dirname, '..');
const fixtureRelative = 'runtime/tests/fixtures/action-host/trusted-proof';
const templateRelative =
  'runtime/tests/fixtures/action-host/trusted-proof-payload/workflow/r4-trusted-proof-v2.yml.template';
const workflowRelative = '.github/workflows/r4-trusted-proof.yml';
const stagedTemplateRelative =
  'runtime/tests/fixtures/action-host/trusted-proof-payload/workflow/r4-trusted-proof-v2.yml.template';
const stagedPreflightRelative =
  'runtime/tests/fixtures/action-host/trusted-proof-payload/workflow/preflight-contract-v2.json';
const stagedPreparationRelative =
  'runtime/tests/fixtures/action-host/trusted-proof-payload/preparation-contract-v2.json';
const stagedPreparationScriptRelative = 'runtime/scripts/prepare-r4-trusted-proof-payload-v2.sh';
const actionSourceSha = '5b5769753653bb3fd3e68cf8b7bb88a1bd350613';
const payloadSourceSha = 'edc594c29a8a6b5fdacfab48643bf221277af200';
const payloadSourceTree = '8bf475a02a4f7307cdce2bbc29dd2bc6c6cf9089';
const payloadSha256 = 'b6405d21987a549540b071215f215cf15339729cb3905ad3294c88bc2edf8c0e';
const templateSha256 = '5ac6907972cd96e5b5f2d3c660aaa349dd5a5486c598bf0887eab44010efa0b8';
const renderedWorkflowSha256 = '5ac6907972cd96e5b5f2d3c660aaa349dd5a5486c598bf0887eab44010efa0b8';
const sealedReceiptTemplateSha256 =
  '46ff02fc0e107bdff5d4d4fbe185d8a4f97b8cb8059b99485a285c8d11a45768';
const sealedRenderedWorkflowSha256 =
  '1dcf42e6c3890614d13ef1a0e6f98ca35e0029c2c78e85d4afdd4f32e29aebd9';
const receiptLineSha256 = '346cf753a0657ba4e25c5271df21afb1a95d2574c3ca8eb2a1f2e772ec776242';
const receiptJsonSha256 = '3556512b430867b41086938f55b6553f5f289fae3a1bb3a62d5755a01f9551e1';
const normalCanarySha256 = 'bc58613e9f389b973f1e44de64021a7acc748fafd857b7fa99466493670db446';
const staleCanarySha256 = '20580dc6193f607a3a1d1b6949013796f8a8c9714d3e5586e4e509a473f1382a';
const fixtureInventory = [
  'authorization-environment-contract.json',
  'authorizations/cleanup.json',
  'authorizations/execution.json',
  'authorizations/setup.json',
  'cleanup-contract.json',
  'cleanup-plan.json',
  'expected-success-role-contract.json',
  'fixture-pr-contract.json',
  'historical/v1/receipt-provenance.json',
  'historical/v1/trusted-proof-payload-receipt.json',
  'receipt-provenance-v2.json',
  'schemas/host-restricted-evidence.schema.json',
  'schemas/private-package-manifest.schema.json',
  'schemas/public-safe-evidence.schema.json',
  'source-map.json',
  'templates/host-restricted-evidence.json',
  'templates/public-safe-evidence.json',
  'traces/normal-two-run.json',
  'traces/stale-head.json',
  'trusted-proof-payload-receipt-v2.json',
];
const fixtureDigests = new Map([
  [
    'authorization-environment-contract.json',
    '0eabf9d8f706ea54ac28e901d3810839ed1dd70ab98688958db85d535c8bceb4',
  ],
  [
    'authorizations/cleanup.json',
    'c628fc31deb048475f65973899aa53c71adf4084a70660bce05894b3141f135a',
  ],
  [
    'authorizations/execution.json',
    '339af52dac9b4f37368551981b6b9e6e9398fe0cb1ecd0b0bc47ca9c6ad3d4e7',
  ],
  ['authorizations/setup.json', 'a7cb429e66a51ebc6006929c16b07216efc15620bd0b9b509b599c668db5ac3f'],
  ['cleanup-contract.json', '6322a614c3118aac9e0684b00b371e1440a5046a8a0fef19df1132759bfea969'],
  ['cleanup-plan.json', '4b480139c00d1c4a496ec3ddf0c5802533fbbd43032cb7e3d919c5d777bd8863'],
  [
    'expected-success-role-contract.json',
    '8d601c863d184f8f8cf3cdae5e1b447eb9fa7aea25fd94d00390a3ac786a92ba',
  ],
  ['fixture-pr-contract.json', '347a2cdf30bd4a28e15f74d939d6c61519d6694022be03c4d5c3cb1c05224efc'],
  [
    'historical/v1/receipt-provenance.json',
    'dbcdf90d09de0d65e8dc6129e8c847fba23c4b1fef0f5379ace40b25063ff80b',
  ],
  [
    'historical/v1/trusted-proof-payload-receipt.json',
    '9b95a87e5f40d7b506e25426e3905aaaf0510ad28d79c8a7ca3737a3952a7b34',
  ],
  [
    'receipt-provenance-v2.json',
    '4dbb79b76dbfe41d8a7e8402e1b58b49af3e74620d75472b868cb07623016bc2',
  ],
  [
    'schemas/host-restricted-evidence.schema.json',
    '5d675eac84d152921bb3ec14bb0b4115ecf9d678995f969ff078d39bde150320',
  ],
  [
    'schemas/public-safe-evidence.schema.json',
    'fab487f9274857335cd976414f070957c812d528f69841caa52c8ab31e836594',
  ],
  [
    'schemas/private-package-manifest.schema.json',
    '01d1ede4e23398a88f5080fca175157363c8cf639aed8cb61185d1e41d878b8f',
  ],
  ['source-map.json', 'f99fba6f95199833597957d1e7b79b47d6754bae3cbc37f2b0b45b4d72ed734e'],
  [
    'templates/host-restricted-evidence.json',
    'af35ff511cdb23c4026a855621bd39c5675ec8cf092b7315ec1dc57896495d4f',
  ],
  [
    'templates/public-safe-evidence.json',
    '1e92721e6d49168f114a9313cb369e6c562c6ae7ac322c5ecb86929a08e32956',
  ],
  [
    'traces/normal-two-run.json',
    '802c3c3392455babd7a54236eb1fca531c40fa81e5ad695a1ed519343c12c28c',
  ],
  ['traces/stale-head.json', '7f8b47b419df4a2a134a703e40bc8b966ba7e15fa5d789b734a389f61b51d539'],
  [
    'trusted-proof-payload-receipt-v2.json',
    '3556512b430867b41086938f55b6553f5f289fae3a1bb3a62d5755a01f9551e1',
  ],
]);

function fail(code) {
  throw new Error(`APR_R4_E3_POLICY_INVALID ${code}`);
}

function sha256(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function readBounded(pathname, maximum = 1024 * 1024) {
  const bytes = fs.readFileSync(pathname);
  if (bytes.length === 0 || bytes.length > maximum) fail('file-size');
  return bytes;
}

function parseCanonical(pathname, maximum = 1024 * 1024) {
  const bytes = readBounded(pathname, maximum);
  if (bytes.at(-1) !== 0x0a || bytes.includes(0x0d)) fail('canonical-encoding');
  let value;
  try {
    value = JSON.parse(bytes.toString('utf8'));
  } catch {
    fail('canonical-json');
  }
  if (`${JSON.stringify(value)}\n` !== bytes.toString('utf8')) fail('canonical-json');
  return { bytes, value };
}

function parseJsonDocument(pathname, maximum = 1024 * 1024) {
  const bytes = readBounded(pathname, maximum);
  if (bytes.at(-1) !== 0x0a || bytes.includes(0x0d)) fail('json-encoding');
  try {
    return { bytes, value: JSON.parse(bytes.toString('utf8')) };
  } catch {
    fail('json');
  }
}

function exactKeys(value, keys, code) {
  if (
    value === null ||
    Array.isArray(value) ||
    typeof value !== 'object' ||
    JSON.stringify(Object.keys(value)) !== JSON.stringify(keys)
  ) {
    fail(code);
  }
}

function count(source, value) {
  return source.split(value).length - 1;
}

function listFiles(root) {
  const result = [];
  const visit = (directory) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const absolute = path.join(directory, entry.name);
      if (entry.isDirectory()) visit(absolute);
      else if (entry.isFile()) result.push(path.relative(root, absolute).replaceAll('\\', '/'));
      else fail('fixture-non-file');
    }
  };
  visit(root);
  return result.sort();
}

function parseWorkflow(pathname) {
  const source = readBounded(pathname).toString('utf8');
  const document = parseDocument(source, { schema: 'core', strict: true, uniqueKeys: true });
  if (document.errors.length !== 0 || document.warnings.length !== 0) fail('workflow-yaml');
  const value = document.toJS({ maxAliasCount: 0 });
  if (value === null || Array.isArray(value) || typeof value !== 'object') fail('workflow-shape');
  return { source, value };
}

function workflowExpressions(value) {
  const expressions = [];
  let offset = 0;
  while (offset < value.length) {
    const opening = value.indexOf('${{', offset);
    if (opening < 0) break;
    let cursor = opening + 3;
    let quote = null;
    let closed = false;
    while (cursor < value.length) {
      const character = value[cursor];
      if (quote !== null) {
        if (character === quote) {
          if (quote === "'" && value[cursor + 1] === "'") {
            cursor += 2;
            continue;
          }
          quote = null;
        }
        cursor += 1;
        continue;
      }
      if (character === "'" || character === '"') {
        quote = character;
        cursor += 1;
        continue;
      }
      if (character === '}' && value[cursor + 1] === '}') {
        expressions.push(value.slice(opening + 3, cursor));
        offset = cursor + 2;
        closed = true;
        break;
      }
      cursor += 1;
    }
    if (!closed) {
      expressions.push(value.slice(opening + 3));
      break;
    }
  }
  return expressions;
}

function workflowExpressionTokens(source) {
  const tokens = [];
  let offset = 0;
  while (offset < source.length) {
    const character = source[offset];
    if (/\s/u.test(character)) {
      offset += 1;
      continue;
    }
    if (/[A-Za-z_]/u.test(character)) {
      const start = offset;
      offset += 1;
      while (offset < source.length && /[A-Za-z0-9_-]/u.test(source[offset])) offset += 1;
      tokens.push({ kind: 'identifier', value: source.slice(start, offset).toLowerCase() });
      continue;
    }
    if (character === "'" || character === '"') {
      const quote = character;
      let value = '';
      offset += 1;
      while (offset < source.length) {
        const current = source[offset];
        if (current === quote) {
          if (quote === "'" && source[offset + 1] === "'") {
            value += "'";
            offset += 2;
            continue;
          }
          offset += 1;
          break;
        }
        if (quote === '"' && current === '\\' && offset + 1 < source.length) {
          value += source[offset + 1];
          offset += 2;
          continue;
        }
        value += current;
        offset += 1;
      }
      tokens.push({ kind: 'string', value: value.toLowerCase() });
      continue;
    }
    if ('.[](),'.includes(character)) {
      tokens.push({ kind: character });
      offset += 1;
      continue;
    }
    tokens.push({ kind: 'operator', value: character });
    offset += 1;
  }
  return tokens;
}

function unwrapExpression(node) {
  let current = node;
  while (
    current?.kind === 'group' ||
    (current?.kind === 'sequence' && current.nodes.length === 1)
  ) {
    current = current.kind === 'group' ? current.expression : current.nodes[0];
  }
  return current;
}

function staticString(node) {
  const current = unwrapExpression(node);
  return current?.kind === 'string' ? current.value : null;
}

function parseWorkflowExpression(source) {
  const tokens = workflowExpressionTokens(source);
  let offset = 0;

  function parseSequence(stops = new Set()) {
    const nodes = [];
    while (offset < tokens.length && !stops.has(tokens[offset].kind)) {
      const before = offset;
      const node = parsePostfix();
      if (node !== null) nodes.push(node);
      if (offset === before) offset += 1;
    }
    return { kind: 'sequence', nodes };
  }

  function parsePrimary() {
    const token = tokens[offset];
    if (token?.kind === 'identifier') {
      offset += 1;
      return { kind: 'identifier', value: token.value };
    }
    if (token?.kind === 'string') {
      offset += 1;
      return { kind: 'string', value: token.value };
    }
    if (token?.kind === '(') {
      offset += 1;
      const expression = parseSequence(new Set([')']));
      if (tokens[offset]?.kind === ')') offset += 1;
      return { kind: 'group', expression };
    }
    return null;
  }

  function parsePostfix() {
    let node = parsePrimary();
    if (node === null) return null;
    while (offset < tokens.length) {
      if (tokens[offset].kind === '.') {
        offset += 1;
        const property = tokens[offset]?.kind === 'identifier' ? tokens[offset].value : null;
        if (property !== null) offset += 1;
        node = { kind: 'access', base: node, property, key: null };
        continue;
      }
      if (tokens[offset].kind === '[') {
        offset += 1;
        const key = parseSequence(new Set([']']));
        if (tokens[offset]?.kind === ']') offset += 1;
        node = { kind: 'access', base: node, property: staticString(key), key };
        continue;
      }
      if (tokens[offset].kind === '(') {
        offset += 1;
        const argumentsList = [];
        while (offset < tokens.length && tokens[offset].kind !== ')') {
          argumentsList.push(parseSequence(new Set([',', ')'])));
          if (tokens[offset]?.kind === ',') offset += 1;
        }
        if (tokens[offset]?.kind === ')') offset += 1;
        node = { kind: 'call', callee: node, arguments: argumentsList };
        continue;
      }
      break;
    }
    return node;
  }

  return parseSequence();
}

function isIdentifier(node, value) {
  const current = unwrapExpression(node);
  return current?.kind === 'identifier' && current.value === value;
}

function containsBareGithubRoot(node) {
  const current = unwrapExpression(node);
  if (current === undefined || current === null) return false;
  if (current.kind === 'identifier') return current.value === 'github';
  if (current.kind === 'access') return containsBareGithubRoot(current.key);
  if (current.kind === 'call') {
    return current.arguments.some((argument) => containsBareGithubRoot(argument));
  }
  if (current.kind === 'sequence') {
    return current.nodes.some((item) => containsBareGithubRoot(item));
  }
  return false;
}

function containsCredentialNode(node) {
  const current = unwrapExpression(node);
  if (current === undefined || current === null) return false;
  if (current.kind === 'identifier') return current.value === 'secrets';
  if (current.kind === 'access') {
    if (
      containsBareGithubRoot(current.base) &&
      (current.property === null || current.property === 'token')
    ) {
      return true;
    }
    return containsCredentialNode(current.base) || containsCredentialNode(current.key);
  }
  if (current.kind === 'call') {
    if (
      isIdentifier(current.callee, 'tojson') &&
      current.arguments.some((argument) => containsBareGithubRoot(argument))
    ) {
      return true;
    }
    return (
      containsCredentialNode(current.callee) ||
      current.arguments.some((argument) => containsCredentialNode(argument))
    );
  }
  if (current.kind === 'sequence') {
    return current.nodes.some((item) => containsCredentialNode(item));
  }
  return false;
}

function collectCredentialExpressions(value, result) {
  if (typeof value === 'string') {
    if (
      workflowExpressions(value).some((expression) =>
        containsCredentialNode(parseWorkflowExpression(expression)),
      )
    ) {
      result.push(value);
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectCredentialExpressions(item, result);
    return;
  }
  if (value !== null && typeof value === 'object') {
    for (const item of Object.values(value)) collectCredentialExpressions(item, result);
  }
}

const reviewedWriteActionRoutes = new Map([
  [
    'r4-trusted-proof.yml\0workflow-run-review',
    [
      'setup-node\0actions/setup-node@249970729cb0ef3589644e2896645e5dc5ba9c38',
      'setup-dotnet\0actions/setup-dotnet@26b0ec14cb23fa6904739307f278c14f94c95bf1',
      'review\0./control-root/.github/actions/agentic-pr-review',
    ],
  ],
  [
    'r4-trusted-proof.yml\0workflow-dispatch-review',
    [
      'setup-node\0actions/setup-node@249970729cb0ef3589644e2896645e5dc5ba9c38',
      'setup-dotnet\0actions/setup-dotnet@26b0ec14cb23fa6904739307f278c14f94c95bf1',
      'review\0./control-root/.github/actions/agentic-pr-review',
    ],
  ],
]);

function exactSourceAcquisitionRun() {
  return `set -euo pipefail
unset GITHUB_TOKEN GH_TOKEN ACTIONS_RUNTIME_TOKEN ACTIONS_ID_TOKEN_REQUEST_TOKEN ACTIONS_ID_TOKEN_REQUEST_URL
unset AGENTIC_PR_REVIEW_TRUSTED_PROOF_PROVIDER_CANARY DEEPSEEK_API_KEY OPENAI_API_KEY AZURE_CLIENT_SECRET AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY GOOGLE_APPLICATION_CREDENTIALS
acquire_exact_public_commit() {
  local destination="$1"
  local expected_sha="$2"
  if [ -e "$destination" ]; then
    echo "APR_R4_E2P_SOURCE_PATH_NOT_FRESH $destination" >&2
    exit 1
  fi
  git init --quiet "$destination"
  git -C "$destination" remote add origin https://github.com/SolusQuest/agentic-pr-review.git
  if git -C "$destination" config --local --get-regexp '^(credential\\.helper|http\\..*\\.extraheader)$'; then
    echo "APR_R4_E2P_SOURCE_CREDENTIAL_CONFIGURATION" >&2
    exit 1
  fi
  git -C "$destination" fetch --depth=1 --no-tags origin "$expected_sha"
  if [ "$(git -C "$destination" rev-parse FETCH_HEAD)" != "$expected_sha" ]; then
    echo "APR_R4_E2P_SOURCE_FETCH_IDENTITY" >&2
    exit 1
  fi
  git -C "$destination" checkout --quiet --detach "$expected_sha"
  if [ "$(git -C "$destination" rev-parse HEAD)" != "$expected_sha" ]; then
    echo "APR_R4_E2P_SOURCE_CHECKOUT_IDENTITY" >&2
    exit 1
  fi
}
acquire_exact_public_commit "$GITHUB_WORKSPACE/control-root" "$CONTROL_ROOT_SHA"
acquire_exact_public_commit "$GITHUB_WORKSPACE/payload-source" "$PAYLOAD_SOURCE_SHA"
`;
}

function validateExactSourceAcquisition(workflowSource, workflow) {
  if (workflowSource.includes('actions/checkout')) fail('source-acquisition-checkout');
  if (workflow.jobs === null || Array.isArray(workflow.jobs) || typeof workflow.jobs !== 'object') {
    fail('source-acquisition-jobs');
  }
  for (const jobId of ['workflow-run-review', 'workflow-dispatch-review']) {
    const job = workflow.jobs[jobId];
    if (
      job === null ||
      Array.isArray(job) ||
      typeof job !== 'object' ||
      !Array.isArray(job.steps)
    ) {
      fail('source-acquisition-job');
    }
    const step = job.steps[0];
    if (
      step === null ||
      Array.isArray(step) ||
      typeof step !== 'object' ||
      JSON.stringify(Object.keys(step)) !== JSON.stringify(['id', 'env', 'run']) ||
      step.id !== 'acquire-exact-sources' ||
      JSON.stringify(step.env) !==
        JSON.stringify({
          GIT_TERMINAL_PROMPT: '0',
          GIT_ASKPASS: '/bin/false',
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_CONFIG_GLOBAL: '/dev/null',
          CONTROL_ROOT_SHA: '${{ github.workflow_sha }}',
          PAYLOAD_SOURCE_SHA: '${{ github.workflow_sha }}',
        }) ||
      step.run !== exactSourceAcquisitionRun()
    ) {
      fail('source-acquisition-contract');
    }
  }
}

const proofMutationPermissions = new Set(['actions', 'contents', 'issues', 'pull-requests']);
const reviewedWritePermissionIdentity = JSON.stringify([
  ['actions', 'write'],
  ['contents', 'read'],
  ['pull-requests', 'write'],
]);

function permissionIdentity(permissions) {
  if (permissions === null || Array.isArray(permissions) || typeof permissions !== 'object') {
    return null;
  }
  return JSON.stringify(
    Object.entries(permissions).sort(([left], [right]) => left.localeCompare(right)),
  );
}

function proofTokenAuthority(permissions) {
  if (permissions === undefined) return 'unbounded';
  if (permissions === 'write-all') return 'write';
  if (permissions === 'read-all') return 'read';
  if (permissions === null || Array.isArray(permissions) || typeof permissions !== 'object') {
    return 'unbounded';
  }
  let authority = 'none';
  for (const [permission, access] of Object.entries(permissions)) {
    if (access !== 'none' && access !== 'read' && access !== 'write') return 'unbounded';
    if (!proofMutationPermissions.has(permission)) continue;
    if (access === 'write') return 'write';
    if (access === 'read') authority = 'read';
  }
  return authority;
}

function jobActionInvocations(job) {
  const invocations = [];
  if (Object.hasOwn(job, 'uses')) {
    invocations.push(`<job>\0${typeof job.uses === 'string' ? job.uses : '<dynamic>'}`);
  }
  if (Array.isArray(job.steps)) {
    for (const [index, step] of job.steps.entries()) {
      if (step === null || Array.isArray(step) || typeof step !== 'object') continue;
      if (!Object.hasOwn(step, 'uses')) continue;
      const id = typeof step.id === 'string' ? step.id : `<step:${index}>`;
      const uses = typeof step.uses === 'string' ? step.uses : '<dynamic>';
      invocations.push(`${id}\0${uses}`);
    }
  }
  return invocations;
}

function validateActionTokenRoutes(name, workflow) {
  if (name === 'cr2-hosted-artifact-proof.yml') {
    try {
      validateCr2HostedArtifactWorkflow(workflow);
    } catch {
      fail('repository-action-token-routes');
    }
    return;
  }
  if (workflow.jobs === null || Array.isArray(workflow.jobs) || typeof workflow.jobs !== 'object') {
    fail('repository-action-token-routes');
  }
  for (const [jobId, job] of Object.entries(workflow.jobs)) {
    if (job === null || Array.isArray(job) || typeof job !== 'object') {
      fail('repository-action-token-routes');
    }
    const permissions = Object.hasOwn(job, 'permissions') ? job.permissions : workflow.permissions;
    const authority = proofTokenAuthority(permissions);
    const invocations = jobActionInvocations(job);
    if (invocations.length === 0 || authority === 'none' || authority === 'read') continue;
    const expected = reviewedWriteActionRoutes.get(`${name}\0${jobId}`);
    if (
      expected === undefined ||
      permissionIdentity(permissions) !== reviewedWritePermissionIdentity ||
      JSON.stringify(invocations) !== JSON.stringify(expected)
    ) {
      fail('repository-action-token-routes');
    }
  }
}

function validateFixtureContracts(fixtureRoot) {
  if (JSON.stringify(listFiles(fixtureRoot)) !== JSON.stringify(fixtureInventory)) {
    fail('fixture-inventory');
  }
  const documents = new Map(
    fixtureInventory.map((relative) => [
      relative,
      relative.startsWith('schemas/')
        ? parseJsonDocument(path.join(fixtureRoot, ...relative.split('/')))
        : parseCanonical(path.join(fixtureRoot, ...relative.split('/'))),
    ]),
  );
  for (const [relative, expected] of fixtureDigests) {
    if (sha256(documents.get(relative).bytes) !== expected) fail('fixture-digest');
  }

  const fixture = documents.get('fixture-pr-contract.json').value;
  const normalBytes = Buffer.concat([
    Buffer.from(fixture.normal.content_utf8, 'utf8'),
    Buffer.of(10),
  ]);
  const staleBytes = Buffer.concat([
    Buffer.from(fixture.stale.advanced_content_utf8, 'utf8'),
    Buffer.of(10),
  ]);
  if (
    fixture.base_source !== 'exact-authorized-default-branch-workflow-commit' ||
    fixture.base_requires_canary_absent !== true ||
    fixture.only_changed_path !== 'proof/apr178-path-canary.txt' ||
    fixture.normal.terminator_hex !== '0a' ||
    fixture.stale.advanced_terminator_hex !== '0a' ||
    sha256(normalBytes) !== normalCanarySha256 ||
    sha256(staleBytes) !== staleCanarySha256
  ) {
    fail('fixture-byte-identity');
  }

  const authorization = documents.get('authorization-environment-contract.json').value;
  if (
    authorization.checkpoints?.map((item) => item.phase).join(',') !== 'setup,execution,cleanup' ||
    authorization.environment?.prevent_self_review !== false ||
    authorization.environment?.administrator_bypass_source !== 'closed-ui-attestation' ||
    authorization.approval_transition?.run_attempt !== 1 ||
    authorization.approval_transition?.approved_at_available !== false ||
    authorization.concurrency?.api_version !== '2026-03-10' ||
    authorization.live_mutation_owner !== 'issue-181'
  ) {
    fail('authorization-environment-contract');
  }
  const cleanup = documents.get('cleanup-contract.json').value;
  if (
    cleanup.successful_inventory?.exact_product_anchor_count !== 7 ||
    cleanup.successful_inventory?.synthetic_inventory_is_authority !== false ||
    cleanup.observed_cleanup_inventory?.authenticated_operation_owned_extra !==
      'recovery-only-delete' ||
    cleanup.observed_cleanup_inventory?.ambiguous_or_cross_operation !==
      'non-deletable-maintainer-handoff' ||
    cleanup.recovery_only_public_projection !== false ||
    cleanup.execution_capability !== 'none'
  ) {
    fail('cleanup-contract');
  }

  const host = documents.get('templates/host-restricted-evidence.json').value;
  const expectedPublic = documents.get('templates/public-safe-evidence.json').value;
  if (
    JSON.stringify(documents.get('source-map.json').value) !== JSON.stringify(host.source_map) ||
    JSON.stringify(documents.get('authorizations/setup.json').value) !==
      JSON.stringify(host.authorizations.setup) ||
    JSON.stringify(documents.get('authorizations/execution.json').value) !==
      JSON.stringify(host.authorizations.execution) ||
    JSON.stringify(documents.get('authorizations/cleanup.json').value) !==
      JSON.stringify(host.authorizations.cleanup)
  ) {
    fail('fixture-cross-binding');
  }
  const roleContract = documents.get('expected-success-role-contract.json').value;
  if (
    roleContract.exact_count !== 7 ||
    roleContract.synthetic_fixture_authority !== false ||
    JSON.stringify(roleContract.roles) !==
      JSON.stringify(host.inventories.expected_success.map((item) => item.role))
  ) {
    fail('success-role-contract');
  }
  const generated = generateCleanupPlan({
    operation_ids: host.identities.operation_ids,
    proof_control: host.proof_control,
    observed_cleanup: host.inventories.observed_cleanup,
    resources: host.cleanup.resources,
  });
  if (
    generated.digest !== host.cleanup.plan_sha256 ||
    generated.canonical !== documents.get('cleanup-plan.json').bytes.toString('utf8')
  ) {
    fail('cleanup-plan-contract');
  }
  if (JSON.stringify(host).includes('approved_at')) fail('unobservable-approval-time');

  const normalTrace = documents.get('traces/normal-two-run.json').value;
  const staleTrace = documents.get('traces/stale-head.json').value;
  if (
    normalTrace.api_version !== '2026-03-10' ||
    normalTrace.pagination_complete !== true ||
    JSON.stringify(normalTrace.ahead_of_run) !==
      JSON.stringify(host.concurrency.normal.ahead_of_run) ||
    staleTrace.api_version !== '2026-03-10' ||
    staleTrace.pagination_complete !== true ||
    staleTrace.proof_control.comments.length !== 4 ||
    staleTrace.follow_on_terminal_inert !== true ||
    JSON.stringify(staleTrace.ahead_of_run) !== JSON.stringify(host.concurrency.stale.ahead_of_run)
  ) {
    fail('trace-contract');
  }

  const ajv = new Ajv({ allErrors: true, strict: true });
  const validateHost = ajv.compile(
    documents.get('schemas/host-restricted-evidence.schema.json').value,
  );
  const validatePublic = ajv.compile(
    documents.get('schemas/public-safe-evidence.schema.json').value,
  );
  ajv.compile(documents.get('schemas/private-package-manifest.schema.json').value);
  if (!validateHost(host)) fail('host-template-schema');
  let projected;
  try {
    projected = projectTrustedProofEvidence(host);
  } catch {
    fail('host-template-contract');
  }
  if (!validatePublic(projected) || JSON.stringify(projected) !== JSON.stringify(expectedPublic)) {
    fail('public-template-contract');
  }
  return documents;
}
// The CR1 actual APR package proof is a separately authorized, read-only token route.
// Keep its complete reviewed semantics closed; formatting alone is irrelevant.
function validateSolusAgentInstallWorkflow(workflow) {
  const expected = {
    name: 'SolusAgent APR managed package proof',
    on: {
      workflow_dispatch: {
        inputs: {
          'expected-head-sha': {
            description: 'Exact reviewed source SHA for this authorized manual proof',
            required: true,
            type: 'string',
          },
          mode: {
            description:
              'Verify qualifies; collect prepares metadata; network-prerequisite is diagnostic; generated-action-tail verifies generated Action and remaining proofs',
            required: true,
            default: 'verify',
            type: 'choice',
            options: ['collect', 'verify', 'network-prerequisite', 'generated-action-tail'],
          },
        },
      },
    },
    permissions: {
      contents: 'read',
      packages: 'read',
    },
    jobs: {
      'install-proof': {
        'runs-on': 'ubuntu-24.04',
        steps: [
          {
            name: 'Bind the trusted manual source before package access',
            env: {
              EXPECTED_HEAD: '${{ inputs.expected-head-sha }}',
              WORKFLOW_HEAD: '${{ github.workflow_sha }}',
            },
            run: 'test "$GITHUB_EVENT_NAME" = workflow_dispatch\ntest "$GITHUB_REPOSITORY" = SolusQuest/agentic-pr-review\ntest "$(uname -m)" = x86_64\n[[ "$EXPECTED_HEAD" =~ ^[a-f0-9]{40}$ ]]\ntest "$EXPECTED_HEAD" = "$GITHUB_SHA"\ntest "$WORKFLOW_HEAD" = "$GITHUB_SHA"\n',
          },
          {
            uses: 'actions/checkout@9c091bb21b7c1c1d1991bb908d89e4e9dddfe3e0',
            with: {
              ref: '${{ github.sha }}',
              'persist-credentials': false,
            },
          },
          {
            uses: 'actions/setup-dotnet@26b0ec14cb23fa6904739307f278c14f94c95bf1',
            env: {
              DOTNET_INSTALL_DIR: '${{ runner.temp }}/apr-solus-sdk',
            },
            with: {
              'dotnet-version': '10.0.109',
            },
          },
          {
            uses: 'actions/setup-node@249970729cb0ef3589644e2896645e5dc5ba9c38',
            with: {
              'node-version': '24',
              architecture: 'x64',
            },
          },
          {
            name: 'Install public proof tooling',
            if: "inputs.mode == 'verify' || inputs.mode == 'generated-action-tail'",
            run: 'npm ci',
          },
          {
            name: 'Install tail process-audit tooling',
            if: "inputs.mode == 'generated-action-tail'",
            run: 'sudo apt-get update\nsudo apt-get install -y strace\n',
          },
          {
            name: 'CR1-D5 target network and TLS prerequisite (no archive qualification)',
            if: "inputs.mode == 'verify' || inputs.mode == 'network-prerequisite'",
            run: 'sudo apt-get update\nsudo apt-get install -y iproute2 openssl\nnode runtime/tests/ActionHostTrustedProofVerifier/ManagedArchive/verify-network.mjs\n',
          },
          {
            name: 'CR1-D5 package-independent transaction selection prerequisite',
            if: "inputs.mode == 'verify' || inputs.mode == 'network-prerequisite'",
            run: 'dotnet test runtime/tests/AgenticPrReview.Runtime.Tests/AgenticPrReview.Runtime.Tests.csproj --nologo --filter FullyQualifiedName~ManagedSelection --maxcpucount:1 -p:PublishAot=false -p:SelfContained=false -p:RestoreSources=https://api.nuget.org/v3/index.json',
          },
          {
            name: 'Cold-cache actual APR managed construction and pin proof',
            if: "inputs.mode != 'network-prerequisite'",
            env: {
              EXPECTED_HEAD: '${{ inputs.expected-head-sha }}',
              GITHUB_TOKEN: '${{ secrets.GITHUB_TOKEN }}',
              GITHUB_ACTOR: '${{ github.actor }}',
              PROOF_MODE:
                "${{ inputs.mode == 'generated-action-tail' && 'verify' || inputs.mode }}",
            },
            run: 'node scripts/release/solus-package-proof.mjs "$PROOF_MODE" "$RUNNER_TEMP/apr-solus-facts"',
          },
          {
            name: 'R6 supporting managed compile (no archive qualification)',
            if: "inputs.mode == 'collect'",
            env: { NUGET_PACKAGES: '${{ runner.temp }}/apr-solus-facts/packages' },
            run: 'dotnet build runtime/src/AgenticPrReview.Runtime/AgenticPrReview.Runtime.csproj -c Release -r linux-x64 --no-restore --nologo -p:APRManagedPackage=true -p:APRReleaseVersion=v0.0.0-internal.1 -p:APRBuildId=0000000000000000000000000000000000000000000000000000000000000000 -p:NuGetAudit=false',
          },
          {
            name: 'CR1-D5 actual original archive and generated Action qualification',
            if: "inputs.mode == 'verify'",
            'timeout-minutes': 210,
            env: { NUGET_PACKAGES: '${{ runner.temp }}/apr-solus-facts/packages' },
            run: 'node runtime/tests/ActionHostTrustedProofVerifier/ManagedArchive/verify-archive.mjs',
          },
          {
            name: 'Actual managed publish archive inventory and roundtrip',
            if: "inputs.mode == 'verify'",
            env: {
              APR_CR1_MANAGED_PROOF: '1',
              NUGET_PACKAGES: '${{ runner.temp }}/apr-solus-facts/packages',
            },
            run: 'npm test -- tests/distribution/build-payload.test.ts --maxWorkers=2 --minWorkers=1',
          },
          {
            name: 'CR1 managed release acquisition and staging proof',
            if: "inputs.mode == 'verify'",
            env: {
              APR_CR1_MANAGED_STAGING_PROOF: '1',
              NUGET_PACKAGES: '${{ runner.temp }}/apr-solus-facts/packages',
            },
            run: 'npm test -- tests/distribution/release-payload.test.ts --maxWorkers=2 --minWorkers=1',
          },
          {
            name: 'CR1 actual APR managed loader proof',
            if: "inputs.mode == 'verify'",
            env: {
              APR_CR1_MANAGED_LOADER_PROOF: '1',
              APR_CR1_MANAGED_APR_LOADER_PROOF: '1',
              NUGET_PACKAGES: '${{ runner.temp }}/apr-solus-facts/packages',
            },
            run: 'npm test -- tests/distribution/managed-host-process.test.ts --maxWorkers=2 --minWorkers=1',
          },
          {
            name: 'CR1 actual generated managed Action and official bridge proof',
            if: "inputs.mode == 'verify' || inputs.mode == 'generated-action-tail'",
            env: {
              NUGET_PACKAGES: '${{ runner.temp }}/apr-solus-facts/packages',
            },
            run: 'node tests/distribution/verify-managed-action.mjs',
          },
          {
            name: 'Retain only sanitized identity and lock metadata',
            if: "inputs.mode != 'network-prerequisite'",
            uses: 'actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9',
            with: {
              name: 'solus-package-metadata',
              path: '${{ runner.temp }}/apr-solus-facts/metadata.json',
              'if-no-files-found': 'error',
              'retention-days': 1,
            },
          },
          {
            name: 'CR1-S1 authenticated Solus state and capture proof',
            if: "inputs.mode == 'verify' || inputs.mode == 'generated-action-tail'",
            env: {
              NUGET_PACKAGES: '${{ runner.temp }}/apr-solus-facts/packages',
            },
            run: 'node runtime/tests/SolusStateEnvelopeFixture/verify.mjs',
          },
          {
            name: 'CR1-R4 controlled Solus provider and accounting proof',
            if: "inputs.mode == 'verify' || inputs.mode == 'generated-action-tail'",
            env: {
              NUGET_PACKAGES: '${{ runner.temp }}/apr-solus-facts/packages',
            },
            run: 'node runtime/tests/SolusProviderAccountingFixture/verify.mjs',
          },
          {
            name: 'CR1-S2 durable Solus context authority proof',
            if: "inputs.mode == 'verify' || inputs.mode == 'generated-action-tail'",
            env: {
              NUGET_PACKAGES: '${{ runner.temp }}/apr-solus-facts/packages',
            },
            run: 'node runtime/tests/SolusContextAuthorityFixture/verify.mjs',
          },
          {
            name: 'CR1-R3 bounded tool and terminal adapter proof',
            if: "inputs.mode == 'verify' || inputs.mode == 'generated-action-tail'",
            env: {
              NUGET_PACKAGES: '${{ runner.temp }}/apr-solus-facts/packages',
            },
            run: 'node runtime/tests/SolusToolAdapterFixture/verify.mjs',
          },
          {
            name: 'CR1-R5 actual managed fresh Host review and capture proof',
            if: "inputs.mode == 'verify' || inputs.mode == 'generated-action-tail'",
            env: {
              NUGET_PACKAGES: '${{ runner.temp }}/apr-solus-facts/packages',
            },
            run: 'node runtime/tests/ActionHostFixture/verify-solus-fresh.mjs',
          },
          {
            name: 'CR1-S3 actual fresh Solus state commit and restart proof',
            if: "inputs.mode == 'verify' || inputs.mode == 'generated-action-tail'",
            env: {
              NUGET_PACKAGES: '${{ runner.temp }}/apr-solus-facts/packages',
            },
            run: 'node runtime/tests/SolusFreshStateCommitFixture/verify.mjs',
          },
          {
            name: 'CR1-S4 actual restored Solus Host review and successor proof',
            if: "inputs.mode == 'verify' || inputs.mode == 'generated-action-tail'",
            env: {
              NUGET_PACKAGES: '${{ runner.temp }}/apr-solus-facts/packages',
            },
            run: 'node runtime/tests/ActionHostFixture/verify-solus-restored.mjs',
          },
          {
            name: 'CR1-V1 actual managed Solus evaluation and replay proof',
            if: "inputs.mode == 'verify' || inputs.mode == 'generated-action-tail'",
            env: {
              NUGET_PACKAGES: '${{ runner.temp }}/apr-solus-facts/packages',
            },
            run: 'bash runtime/scripts/verify-r5-evaluation.sh managed',
          },
          {
            name: 'CR1-V2 actual Solus economics and prefix evidence proof',
            if: "inputs.mode == 'verify' || inputs.mode == 'generated-action-tail'",
            env: {
              NUGET_PACKAGES: '${{ runner.temp }}/apr-solus-facts/packages',
            },
            run: 'sudo apt-get update\nsudo apt-get install -y strace\nbash runtime/scripts/verify-r6-economics.sh managed\n',
          },
          {
            name: 'CR1-V3 actual managed review capacity proof',
            if: "inputs.mode == 'verify' || inputs.mode == 'generated-action-tail'",
            env: {
              NUGET_PACKAGES: '${{ runner.temp }}/apr-solus-facts/packages',
            },
            run: 'bash runtime/scripts/verify-r7-capacity.sh managed',
          },
        ],
      },
    },
  };
  // A1's finite, read-only actual Runner proof. Existing modes keep their exact selected routes.
  const dispatch = expected.on.workflow_dispatch.inputs;
  dispatch.mode.description =
    'Verify qualifies; collect prepares metadata; network-prerequisite is diagnostic; generated-action-tail runs retained proofs; composite-action proves the actual Runner entry; provider-accounting verifies controlled provider accounting only';
  dispatch.mode.options.push('composite-action', 'provider-accounting');
  const steps = expected.jobs['install-proof'].steps;
  steps.find((step) => step.uses?.startsWith('actions/checkout@')).with['fetch-depth'] = 0;
  for (const name of [
    'Install public proof tooling',
    'CR1 actual generated managed Action and official bridge proof',
  ])
    steps.find((step) => step.name === name).if += " || inputs.mode == 'composite-action'";
  steps.find((step) => step.name === 'Install tail process-audit tooling').if +=
    " || inputs.mode == 'composite-action'";
  steps.find(
    (step) => step.name === 'Cold-cache actual APR managed construction and pin proof',
  ).env.PROOF_MODE =
    "${{ (inputs.mode == 'generated-action-tail' || inputs.mode == 'composite-action' || inputs.mode == 'provider-accounting') && 'verify' || inputs.mode }}";
  for (const name of [
    'Install public proof tooling',
    'CR1-R4 controlled Solus provider and accounting proof',
  ])
    steps.find((step) => step.name === name).if += " || inputs.mode == 'provider-accounting'";
  const retained = steps.findIndex(
    (step) => step.name === 'Retain only sanitized identity and lock metadata',
  );
  steps[retained].if += " && inputs.mode != 'composite-action'";
  const a1 = [
    {
      name: 'Prepare finite actual Runner composite proof',
      id: 'a1_setup',
      if: "inputs.mode == 'composite-action'",
      env: {
        EXPECTED_HEAD: '${{ inputs.expected-head-sha }}',
        WORKFLOW_HEAD: '${{ github.workflow_sha }}',
        NUGET_PACKAGES: '${{ runner.temp }}/apr-solus-facts/packages',
      },
      run: 'node tests/distribution/composite-hosted-setup.mjs',
    },
  ];
  const verify = {
    name: 'Verify actual Runner mappings and loopback-only SDK execution',
    if: "always() && inputs.mode == 'composite-action' && steps.a1_setup.outcome == 'success'",
    env: {
      EXPECTED_HEAD: '${{ inputs.expected-head-sha }}',
      APR_A1_COMPOSITE_CONFIG: '${{ steps.a1_setup.outputs.config }}',
    },
    run: 'node tests/distribution/composite-hosted-verify.mjs',
  };
  for (const name of ['valid', 'invalid-input', 'unbound', 'missing-capability']) {
    const id = 'a1_' + name.replaceAll('-', '_'),
      key = name.toUpperCase().replaceAll('-', '_');
    a1.push({
      name: 'Actual immutable composite ' + name,
      id,
      if: "inputs.mode == 'composite-action'",
      'continue-on-error': true,
      uses: 'SolusQuest/agentic-pr-review/.github/actions/agentic-pr-review@e96876af96255e54f1097fe19d4fd51ef23ddb55',
      with: { 'pr-number': name === 'invalid-input' ? '01' : '344' },
      env: {
        NODE_OPTIONS: '${{ steps.a1_setup.outputs.preload }}',
        APR_A1_COMPOSITE_CONFIG: '${{ steps.a1_setup.outputs.config }}',
        APR_A1_CASE: name,
      },
    });
    verify.env['APR_A1_OUTPUT_' + key] = '${{ toJSON(steps.' + id + '.outputs) }}';
    verify.env['APR_A1_OUTCOME_' + key] = '${{ steps.' + id + '.outcome }}';
  }
  steps.splice(retained, 0, ...a1, verify);
  // V1 keeps the guarded verify route as the sole dual-archive owner.
  const archive = steps.findIndex(
    (step) => step.name === 'CR1-D5 actual original archive and generated Action qualification',
  );
  steps[archive].name = 'CR2-V1 complete runtime and original archive qualification';
  steps[archive].run = 'bash runtime/scripts/verify-runtime.sh all';
  Object.assign(steps[archive].env, {
    APR_TEST_MANAGED_CUSTODY_CONSUME: '1',
    EXPECTED_HEAD: '${{ inputs.expected-head-sha }}',
    WORKFLOW_HEAD: '${{ github.workflow_sha }}',
  });
  steps.splice(archive + 1, 0, {
    name: 'CR2-V1 selected Linux runtime integration',
    if: "inputs.mode == 'verify'",
    env: { NUGET_PACKAGES: '${{ runner.temp }}/apr-solus-facts/packages' },
    run: 'npm run runtime:integration',
  });
  // Separately admitted dependency-byte readback. Preserve every other route
  // exactly; this adds neither production adoption nor binary artifact access.
  dispatch.mode.options.push('registry-readback');
  const readbackAfter = steps.findIndex(
    (step) => step.name === 'Cold-cache actual APR managed construction and pin proof',
  );
  steps[readbackAfter].if += " && inputs.mode != 'registry-readback'";
  steps.splice(
    readbackAfter + 1,
    0,
    {
      name: 'Read back only the five published private registry packages',
      if: "inputs.mode == 'registry-readback'",
      'timeout-minutes': 25,
      env: {
        EXPECTED_HEAD: '${{ inputs.expected-head-sha }}',
        WORKFLOW_HEAD: '${{ github.workflow_sha }}',
        GITHUB_TOKEN: '${{ secrets.GITHUB_TOKEN }}',
        GITHUB_ACTOR: '${{ github.actor }}',
      },
      run: 'node scripts/release/solus-package-proof.mjs registry-readback "$RUNNER_TEMP/apr-solus-registry-readback"',
    },
    {
      name: 'Retain only the closed registry byte-proof manifest',
      if: "inputs.mode == 'registry-readback' && success()",
      uses: 'actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9',
      with: {
        name: 'solus-registry-readback-metadata',
        path: '${{ runner.temp }}/apr-solus-registry-readback/metadata.json',
        'if-no-files-found': 'error',
        'retention-days': 1,
      },
    },
  );
  steps.find((step) => step.name === 'Retain only sanitized identity and lock metadata').if +=
    " && inputs.mode != 'registry-readback'";
  // A separately admitted no-provider cache/M1 purpose. Read-only Actions
  // metadata authority is an explicit shared-workflow exception for its run binding.
  dispatch.mode.options.push('private-managed-regression');
  dispatch['preparation-posted-at-utc'] = {
    description:
      'Canonical UTC intent time for the separately authorized private-managed-regression mode only',
    required: false,
    type: 'string',
  };
  dispatch['preparation-valid-until-utc'] = {
    description: 'Immutable canonical UTC deadline for that preparation-only purpose',
    required: false,
    type: 'string',
  };
  expected.permissions.actions = 'read';
  expected.jobs['install-proof']['timeout-minutes'] =
    "${{ inputs.mode == 'private-managed-regression' && 15 || 360 }}";
  steps.find((step) => step.name === 'Install public proof tooling').if +=
    " || inputs.mode == 'private-managed-regression'";
  for (const name of [
    'Cold-cache actual APR managed construction and pin proof',
    'Retain only sanitized identity and lock metadata',
  ])
    steps.find((step) => step.name === name).if +=
      " && inputs.mode != 'private-managed-regression'";
  const preparationAfter = steps.findIndex(
    (step) => step.name === 'Retain only the closed registry byte-proof manifest',
  );
  steps.splice(preparationAfter + 1, 0, {
    name: 'Fixed private cache and managed regression only',
    if: "inputs.mode == 'private-managed-regression'",
    env: {
      EXPECTED_HEAD: '${{ inputs.expected-head-sha }}',
      WORKFLOW_HEAD: '${{ github.workflow_sha }}',
      GITHUB_TOKEN: '${{ secrets.GITHUB_TOKEN }}',
      PREPARATION_POSTED_AT_UTC: '${{ inputs.preparation-posted-at-utc }}',
      PREPARATION_VALID_UNTIL_UTC: '${{ inputs.preparation-valid-until-utc }}',
    },
    run: 'node tests/distribution/verify-managed-action.mjs --test-only-private-managed-regression',
  });
  // Retain only four already-public ZIP streams in a disjoint read-only job.
  // Its exact route is closed independently of every package proof mode.
  dispatch.mode.options.push('retain-public-storage');
  expected.jobs['install-proof'].if = "inputs.mode != 'retain-public-storage'";
  expected.jobs['retain-public-storage'] = {
    if: "inputs.mode == 'retain-public-storage'",
    'runs-on': 'ubuntu-24.04',
    'timeout-minutes': 30,
    permissions: { contents: 'read', actions: 'read' },
    steps: [
      {
        uses: 'actions/checkout@9c091bb21b7c1c1d1991bb908d89e4e9dddfe3e0',
        with: { ref: '${{ github.sha }}', 'persist-credentials': false },
      },
      {
        uses: 'actions/setup-node@249970729cb0ef3589644e2896645e5dc5ba9c38',
        with: { 'node-version': '24' },
      },
      { name: 'Install existing public locked artifact tooling', run: 'npm ci' },
      {
        name: 'Retain only the four original public ZIP byte streams',
        env: {
          EXPECTED_HEAD: '${{ inputs.expected-head-sha }}',
          WORKFLOW_HEAD: '${{ github.workflow_sha }}',
          GITHUB_TOKEN: '${{ github.token }}',
        },
        uses: './.github/actions/r7-release',
        with: { phase: 'retain-public-storage' },
      },
    ],
  };
  if (!isDeepStrictEqual(workflow, expected)) fail('solus-agent-install-route');
}

// L1 acquisition proof is one separately authorized read-only manual route.
// Compare every reviewed field before allowing its credential/artifact inventory.
function validateLoggingRegistryProofWorkflow(workflow) {
  const expected = {
    name: 'L1 exact telemetry registry proof',
    on: {
      workflow_dispatch: {
        inputs: {
          'expected-head': {
            description: 'Exact separately reviewed and authorized proof workflow commit',
            type: 'string',
            required: true,
          },
        },
      },
    },
    permissions: {
      contents: 'read',
      packages: 'read',
    },
    jobs: {
      prove: {
        'runs-on': 'ubuntu-24.04',
        'timeout-minutes': 15,
        steps: [
          {
            name: 'Bind actual consuming repository and exact authorized workflow',
            env: {
              EXPECTED: '${{ inputs.expected-head }}',
              WORKFLOW_SHA: '${{ github.workflow_sha }}',
            },
            shell: 'bash',
            run: 'set -euo pipefail\ntest "$GITHUB_EVENT_NAME" = workflow_dispatch\ntest "$GITHUB_REF" = refs/heads/main\n[[ "$EXPECTED" =~ ^[a-f0-9]{40}$ ]]\ntest "$GITHUB_SHA" = "$EXPECTED"\ntest "$WORKFLOW_SHA" = "$EXPECTED"\ncase "$GITHUB_REPOSITORY:$GITHUB_REPOSITORY_ID" in\n  SolusQuest/contract-scribe:1297409952|SolusQuest/agentic-pr-review:1263978368) ;;\n  *) exit 1 ;;\nesac\ntest "$(uname -m)" = x86_64\n',
          },
          {
            uses: 'actions/checkout@9c091bb21b7c1c1d1991bb908d89e4e9dddfe3e0',
            with: {
              ref: '${{ github.sha }}',
              'persist-credentials': false,
            },
          },
          {
            uses: 'actions/checkout@9c091bb21b7c1c1d1991bb908d89e4e9dddfe3e0',
            with: {
              repository: 'SolusQuest/solus-agent',
              ref: 'c96a1b5cf9746a7fa569a339c583e07e3e103ee6',
              path: 'solus-source',
              'fetch-depth': 0,
              'persist-credentials': false,
            },
          },
          {
            name: 'Verify exact candidate source and historical Api prerequisite',
            shell: 'bash',
            run: 'set -euo pipefail\ntest "$(git -C solus-source rev-parse HEAD)" = c96a1b5cf9746a7fa569a339c583e07e3e103ee6\ngit -C solus-source cat-file -e cb5f5ef8fc39a24f888065052078d40722e7680b^{commit}\n',
          },
          {
            uses: 'actions/setup-dotnet@26b0ec14cb23fa6904739307f278c14f94c95bf1',
            with: {
              'global-json-file': 'solus-source/global.json',
            },
          },
          {
            uses: 'actions/setup-node@249970729cb0ef3589644e2896645e5dc5ba9c38',
            with: {
              'node-version': '24.21.0',
              architecture: 'x64',
            },
          },
          {
            name: 'Install existing local verifier dependencies',
            run: 'npm ci --prefix solus-source/scripts/logging',
          },
          {
            name: 'Obtain finite CLI pull bearer and prove with this repository token',
            shell: 'bash',
            env: {
              GITHUB_TOKEN: '${{ secrets.GITHUB_TOKEN }}',
              GITHUB_ACTOR: '${{ github.actor }}',
              SOLUS_SOURCE_ROOT: '${{ github.workspace }}/solus-source',
              SOLUS_MANIFEST_PATH:
                '${{ github.workspace }}/scripts/solus-logging-proof/logging-release.json',
              SOLUS_PROOF_REPORT: '${{ runner.temp }}/solus-logging-registry-proof.json',
            },
            run: 'set -euo pipefail\nset +x\n# Existing runtime GITHUB_TOKEN only. No credential or registry login file.\nSOLUS_CLI_READ_BEARER=$(curl --silent --show-error --fail --max-time 30 --config - \'https://ghcr.io/token?service=ghcr.io&scope=repository%3Asolusquest%2Fsolus-logging-cli%3Apull\' <<EOF | python3 -c \'import json,sys; d=json.load(sys.stdin); t=d.get("token") or d.get("access_token"); assert isinstance(t,str) and t and not any(c.isspace() for c in t); print(t,end="")\'\nuser = "$GITHUB_ACTOR:$GITHUB_TOKEN"\nEOF\n)\necho "::add-mask::$SOLUS_CLI_READ_BEARER"\nexport SOLUS_CLI_READ_BEARER\nnode scripts/solus-logging-proof/consumer-proof.mjs --execute "$GITHUB_REPOSITORY"\nunset SOLUS_CLI_READ_BEARER GITHUB_TOKEN\n',
          },
          {
            name: 'Retain bounded metadata only',
            uses: 'actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9',
            with: {
              name: 'solus-logging-registry-proof',
              path: '${{ runner.temp }}/solus-logging-registry-proof.json',
              'if-no-files-found': 'error',
              'retention-days': 3,
            },
          },
        ],
      },
    },
  };
  if (!isDeepStrictEqual(workflow, expected)) fail('logging-registry-proof-route');
}

function validateRepositorySecretRoutes(workflowsRoot) {
  const workflowFiles = fs
    .readdirSync(workflowsRoot)
    .filter((name) => /\.ya?ml$/u.test(name))
    .sort();
  const observed = [];
  let allSource = '';
  const proofAnchors = [
    'R4_TRUSTED_PROOF_AUTHORIZATION',
    'environment: r4-trusted-proof',
    'prepare-r4-trusted-proof-payload-current.sh',
    'uses: ./control-root/.github/actions/agentic-pr-review',
    'AGENTIC_PR_REVIEW_PREPARED_',
    'AGENTIC_PR_REVIEW_ACTION_SOURCE_SHA',
    'AGENTIC_PR_REVIEW_PAYLOAD_BUILD_DISCRIMINATOR',
    'barrier hold',
    'barrier verify-completed',
    'barrier cleanup',
  ];
  for (const name of workflowFiles) {
    const { source, value } = parseWorkflow(path.join(workflowsRoot, name));
    allSource += `${source}\n`;
    if (name === 'solus-agent-package-proof.yml') validateSolusAgentInstallWorkflow(value);
    if (name === 'solus-logging-registry-proof.yml') validateLoggingRegistryProofWorkflow(value);
    if (name !== 'r4-trusted-proof.yml' && proofAnchors.some((anchor) => source.includes(anchor))) {
      fail('repository-proof-route-owner');
    }
    if (name === 'release.yml') {
      try {
        verifyCandidateWorkflow(value);
      } catch {
        fail('repository-alternate-route');
      }
    }
    if (/actions\/(?:upload|download)-artifact/u.test(source)) {
      // The Solus route was checked in full above; its mode-selected artifact
      // is sanitized metadata, with no private package bytes.
      if (
        name !== 'release.yml' &&
        name !== 'solus-agent-package-proof.yml' &&
        name !== 'solus-logging-registry-proof.yml'
      ) {
        if (name !== 'runtime-ci.yml') fail('repository-alternate-route');
        try {
          // CI2 retains its existing closed receipt transport; P1 was fully
          // checked above, including when its artifact actions are removed.
          verifyRuntimeCiWorkflow(value, parseWorkflow(path.join(workflowsRoot, 'ci.yml')).value);
        } catch {
          fail('repository-alternate-route');
        }
      }
    }
    const expressions = [];
    collectCredentialExpressions(value, expressions);
    for (const expression of expressions) observed.push(`${name}\0${expression}`);
    validateActionTokenRoutes(name, value);
  }
  const expected = [
    ...(workflowFiles.includes('solus-logging-registry-proof.yml')
      ? ['solus-logging-registry-proof.yml\0${{ secrets.GITHUB_TOKEN }}']
      : []),
    ...(workflowFiles.includes('cr2-hosted-artifact-proof.yml')
      ? ['cr2-hosted-artifact-proof.yml\0${{ secrets.GITHUB_TOKEN }}']
      : []),
    ...(workflowFiles.includes('solus-agent-package-proof.yml')
      ? // Three textual references in the exactly validated disjoint mode families.
        // Only one selected preparation/readback/construction step receives the token.
        Array.from(
          { length: 3 },
          () => 'solus-agent-package-proof.yml\0${{ secrets.GITHUB_TOKEN }}',
        )
      : []),
    // One runtime token reference, only in the exact isolated public copy job.
    ...(workflowFiles.includes('solus-agent-package-proof.yml')
      ? ['solus-agent-package-proof.yml\0${{ github.token }}']
      : []),
    ...(workflowFiles.includes('release.yml')
      ? Array.from({ length: 16 }, () => `release.yml\0\${{ github.token }}`)
      : []),
    ...(workflowFiles.includes('release.yml')
      ? [
          'release.yml\0${{ secrets.R7_STAGING_TOKEN }}',
          'release.yml\0${{ secrets.R7_PUBLISH_TOKEN }}',
          'release.yml\0${{ secrets.R7_PROTECTION_TOKEN }}',
        ]
      : []),
    // The closed V2 main/manual route uses read access for admission, three
    // exact downloads, Runner fixture authentication, and final verification.
    ...(workflowFiles.includes('runtime-ci.yml')
      ? Array.from({ length: 6 }, () => `runtime-ci.yml\0\${{ github.token }}`)
      : []),
    `r3-live-proof.yml\0\${{ secrets.R3_LIVE_PROOF_DEEPSEEK_API_KEY }}`,
    ...Array.from({ length: 5 }, () => `r4-trusted-proof.yml\0\${{ secrets.GITHUB_TOKEN }}`),
    ...Array.from(
      { length: 2 },
      () => `r4-trusted-proof.yml\0\${{ secrets.AGENTIC_PR_REVIEW_TRUSTED_PROOF_PROVIDER_CANARY }}`,
    ),
    ...Array.from(
      { length: 2 },
      () => `r4-trusted-proof.yml\0\${{ secrets.AGENTIC_PR_REVIEW_STATE_KEY }}`,
    ),
    ...Array.from(
      { length: 2 },
      () => `r4-trusted-proof.yml\0\${{ secrets.AGENTIC_PR_REVIEW_PREVIOUS_STATE_KEY || '' }}`,
    ),
  ];
  if (JSON.stringify(observed.sort()) !== JSON.stringify(expected.sort())) {
    fail('repository-secret-routes');
  }
  if (
    /secrets\s*:\s*inherit/u.test(allSource) ||
    allSource.includes('secrets.AGENTIC_REVIEW_DEEPSEEK_API_KEY') ||
    /pull_request_target|actions\/cache/u.test(allSource)
  ) {
    fail('repository-alternate-route');
  }
}

export function checkR4TrustedProof(options = {}) {
  const root = options.root ?? repositoryRoot;
  const fixtureRoot = options.fixtureRoot ?? path.join(root, ...fixtureRelative.split('/'));
  const workflowPath = options.workflowPath ?? path.join(root, ...workflowRelative.split('/'));
  const templatePath = options.templatePath ?? path.join(root, ...templateRelative.split('/'));
  const workflowsRoot = options.workflowsRoot ?? path.join(root, '.github', 'workflows');
  const templateBytes = readBounded(templatePath);
  const workflowBytes = readBounded(workflowPath);
  if (
    templateBytes.includes(0x0d) ||
    workflowBytes.includes(0x0d) ||
    sha256(templateBytes) !== templateSha256 ||
    count(templateBytes.toString('utf8'), '__ACTION_SOURCE_SHA__') !== 0 ||
    count(templateBytes.toString('utf8'), '__PAYLOAD_SOURCE_SHA__') !== 0 ||
    count(templateBytes.toString('utf8'), '__PAYLOAD_SHA256__') !== 0
  ) {
    fail('template-identity');
  }
  const rendered = templateBytes.toString('utf8');
  if (
    workflowBytes.toString('utf8') !== rendered ||
    sha256(workflowBytes) !== renderedWorkflowSha256 ||
    extractPreflight(workflowBytes) !== extractPreflight(templateBytes)
  ) {
    fail('rendered-workflow');
  }
  const parsedWorkflow = parseWorkflow(workflowPath);
  validateExactSourceAcquisition(parsedWorkflow.source, parsedWorkflow.value);
  const documents = validateFixtureContracts(fixtureRoot);
  const capturePlanSource = fs.readFileSync(
    path.join(root, 'runtime', 'tests', 'ActionHostTrustedProofCapture', 'CapturePlan.cs'),
    'utf8',
  );
  if (!capturePlanSource.includes(fixtureDigests.get('source-map.json'))) {
    fail('capture-plan-source-map-identity');
  }
  const oracleProject = fs.readFileSync(
    path.join(
      root,
      'runtime',
      'tests',
      'ActionHostTrustedProofEvidenceOracle',
      'AgenticPrReview.Runtime.ActionHostTrustedProofEvidenceOracle.csproj',
    ),
    'utf8',
  );
  const oracleSource = fs.readFileSync(
    path.join(root, 'runtime', 'tests', 'ActionHostTrustedProofEvidenceOracle', 'Program.cs'),
    'utf8',
  );
  const oracleBuildProject = fs.readFileSync(
    path.join(
      root,
      'runtime',
      'tests',
      'ActionHostTrustedProofOracleBuild',
      'AgenticPrReview.Runtime.ActionHostTrustedProofOracleBuild.csproj',
    ),
    'utf8',
  );
  const oracleBuildSource = fs.readFileSync(
    path.join(root, 'runtime', 'tests', 'ActionHostTrustedProofOracleBuild', 'Program.cs'),
    'utf8',
  );
  const authorizedSnapshotSource = fs.readFileSync(
    path.join(
      root,
      'runtime',
      'tests',
      'ActionHostTrustedProofOracleBuild',
      'AuthorizedGitSnapshot.cs',
    ),
    'utf8',
  );
  const assemblerSource = fs.readFileSync(
    path.join(root, 'scripts', 'assemble-r4-trusted-proof-evidence.mjs'),
    'utf8',
  );
  const assemblerBoundarySource = fs.readFileSync(
    path.join(root, 'runtime', 'tests', 'ActionHostTrustedProofEvidenceAssembler', 'Program.cs'),
    'utf8',
  );
  const publicCorpusSource = fs.readFileSync(
    path.join(
      root,
      'runtime',
      'tests',
      'ActionHostTrustedProofEvidenceAssembler',
      'PublicSurfaceCorpusLease.cs',
    ),
    'utf8',
  );
  if (
    !oracleProject.includes('TrustedProofOracleSourceSha') ||
    !oracleProject.includes('TrustedProofOracleSourceTree') ||
    oracleProject.includes('TrustedProofOracleBuildReceiptArgument') ||
    oracleSource.includes('OracleBuildReceipt') ||
    !oracleBuildProject.includes('TrustedProofOracleBuildSourceRootArgument') ||
    !oracleBuildProject.includes('TrustedProofOracleBuildSourceTreeCommand') ||
    !oracleBuildSource.includes('--source-commit') ||
    !oracleBuildSource.includes('--source-tree') ||
    !oracleBuildSource.includes('--git-executable') ||
    !oracleBuildSource.includes('--dotnet-executable') ||
    !oracleBuildSource.includes('--build-receipt-output') ||
    !oracleBuildSource.includes('--snapshot-directory') ||
    !oracleBuildSource.includes('--intermediate-directory') ||
    !oracleBuildSource.includes('AuthorizedGitSnapshot.Materialize') ||
    !oracleBuildSource.includes('CreateFreshBuildDirectory') ||
    !oracleBuildSource.includes('snapshot.Validate()') ||
    !oracleBuildSource.includes('"--artifacts-path"') ||
    !oracleBuildSource.includes('"--configfile"') ||
    !oracleBuildSource.includes('"-p:ActionHostVerifierFrameworkReference=true"') ||
    !oracleBuildSource.includes('start.Environment.Clear()') ||
    !oracleBuildSource.includes('DOTNET_CLI_HOME') ||
    !oracleBuildSource.includes('USERPROFILE') ||
    !authorizedSnapshotSource.includes('"ls-tree", "-rz", "--full-tree"') ||
    !authorizedSnapshotSource.includes('"cat-file", "--batch"') ||
    !authorizedSnapshotSource.includes('FileMode.CreateNew') ||
    !authorizedSnapshotSource.includes('lease.Validate()') ||
    !authorizedSnapshotSource.includes('GIT_NO_REPLACE_OBJECTS') ||
    !authorizedSnapshotSource.includes('IncrementalHash.CreateHash(HashAlgorithmName.SHA1)') ||
    !authorizedSnapshotSource.includes('SetWindowsAccess') ||
    !oracleBuildSource.includes('"apr-r4-e3-independent-oracle-build-receipt-v2"') ||
    assemblerSource.includes('--assembly-input') ||
    !assemblerSource.includes('--source-bundle') ||
    !assemblerSource.includes('--post-cleanup-capture-manifest') ||
    !assemblerSource.includes('--cleanup-authorization-readback') ||
    !assemblerSource.includes('--cleanup-execution') ||
    !assemblerSource.includes('--oracle-assembly') ||
    !assemblerSource.includes('--production-assembly') ||
    !assemblerSource.includes('--public-scan-output') ||
    !assemblerSource.includes('--public-candidate-output') ||
    !assemblerSource.includes('--public-log-root') ||
    !assemblerBoundarySource.includes('AcquirePinnedFile') ||
    !assemblerBoundarySource.includes('lease.Validate()') ||
    !assemblerBoundarySource.includes('AssertCredentialCopiesAbsent') ||
    !assemblerBoundarySource.includes('Console.OpenStandardInput()') ||
    !assemblerBoundarySource.includes('ReadProtectedScanInput') ||
    !assemblerBoundarySource.includes('RedirectStandardInput = true') ||
    !assemblerBoundarySource.includes('process.StandardInput.Close()') ||
    !assemblerBoundarySource.includes('PublicSurfaceCorpusLease.Open') ||
    !assemblerBoundarySource.includes('publicCorpus.AssertAbsent') ||
    !assemblerBoundarySource.includes('publicCorpus.AssertExactDocumentAbsent') ||
    !assemblerBoundarySource.includes('publicCorpus.ValidateComplete') ||
    !assemblerBoundarySource.includes('WritePublicCreateNew') ||
    !assemblerBoundarySource.includes('CreatedEvidenceFileReceipt') ||
    publicCorpusSource.includes('ContainsProtectedFragment') ||
    !publicCorpusSource.includes('IndexOf(protectedValue)') ||
    !publicCorpusSource.includes('EnumerateDigests') ||
    !assemblerBoundarySource.includes('ValidatePrivateManifest') ||
    !assemblerBoundarySource.includes('assemble-r4-trusted-proof-evidence.mjs')
  ) {
    fail('evidence-authority-chain');
  }
  const historicalReceiptPath = path.join(
    fixtureRoot,
    'historical',
    'v1',
    'trusted-proof-payload-receipt.json',
  );
  verifySealedReceipt({ receiptPath: historicalReceiptPath, sourceRoot: root });
  const receiptPath = path.join(fixtureRoot, 'trusted-proof-payload-receipt-v2.json');
  const receipt = verifySealedReceiptV2({ receiptPath, sourceRoot: root });
  const receiptBytes = documents.get('trusted-proof-payload-receipt-v2.json').bytes;
  if (
    sha256(receiptBytes) !== receiptJsonSha256 ||
    sha256(Buffer.concat([Buffer.from('APR_R4_E2P_RECEIPT_V2 '), receiptBytes])) !==
      receiptLineSha256 ||
    receipt.source_commit !== payloadSourceSha ||
    receipt.source_tree !== payloadSourceTree ||
    receipt.compiled_payload_source_commit !== payloadSourceSha ||
    receipt.compiled_payload_source_tree !== payloadSourceTree ||
    receipt.action_source_sha !== actionSourceSha ||
    receipt.payload_sha256 !== payloadSha256 ||
    receipt.workflow_topology_sha256 !== sealedReceiptTemplateSha256 ||
    receipt.result !== 'passed'
  ) {
    fail('receipt-identity');
  }
  const provenance = documents.get('receipt-provenance-v2.json').value;
  exactKeys(
    provenance,
    [
      'kind',
      'issue',
      'predecessor_issue',
      'predecessor_pr',
      'source_commit',
      'source_tree',
      'materialization_run_id',
      'materialization_job_id',
      'receipt_line_sha256',
      'receipt_json_sha256',
      'workflow_template_sha256',
      'rendered_workflow_sha256',
      'action_source_sha',
      'payload_sha256',
      'result',
    ],
    'receipt-provenance-shape',
  );
  if (
    provenance.kind !== 'apr-r4-e3-receipt-provenance-v2' ||
    provenance.issue !== 222 ||
    provenance.predecessor_issue !== 221 ||
    provenance.predecessor_pr !== 223 ||
    provenance.source_commit !== payloadSourceSha ||
    provenance.source_tree !== payloadSourceTree ||
    provenance.materialization_run_id !== '32846692929' ||
    provenance.materialization_job_id !== '97797924152' ||
    provenance.receipt_line_sha256 !== receiptLineSha256 ||
    provenance.receipt_json_sha256 !== receiptJsonSha256 ||
    provenance.workflow_template_sha256 !== sealedReceiptTemplateSha256 ||
    provenance.rendered_workflow_sha256 !== sealedRenderedWorkflowSha256 ||
    provenance.action_source_sha !== actionSourceSha ||
    provenance.payload_sha256 !== payloadSha256 ||
    provenance.result !== 'passed'
  ) {
    fail('receipt-provenance-values');
  }
  const stagedTemplate = readBounded(path.join(root, ...stagedTemplateRelative.split('/')));
  const stagedSource = stagedTemplate.toString('utf8');
  const stagedPreflight = parseJsonDocument(
    path.join(root, ...stagedPreflightRelative.split('/')),
    16_384,
  ).value;
  const stagedInline = extractPreflight(stagedTemplate);
  if (
    stagedTemplate.includes(0x0d) ||
    stagedSource.includes('__ACTION_SOURCE_SHA__') ||
    stagedSource.includes('__PAYLOAD_SOURCE_SHA__') ||
    stagedSource.includes('__PAYLOAD_SHA256__') ||
    !stagedInline.includes("'apr-r4-e2p-authorization-manifest-v2'") ||
    !stagedInline.includes('authorizationText !== manifest') ||
    !stagedInline.includes('authorization-source-identity') ||
    !stagedInline.includes('pull.merged_at !== null') ||
    !stagedInline.includes("pull.base?.ref !== 'main'") ||
    !stagedInline.includes("!lowerHex40.test(pull.base?.sha ?? '')")
  ) {
    fail('staged-v2-preflight');
  }
  exactKeys(
    stagedPreflight,
    [
      'kind',
      'origin',
      'route',
      'accept',
      'api_version',
      'authentication',
      'redirect',
      'timeout_ms',
      'maximum_response_bytes',
      'branch_pattern',
      'base_ref',
      'payload_source_identity',
      'workflow_run',
      'authorization_variable',
      'authorization_value',
      'authorization_manifest_kind',
      'authorization_manifest_order',
      'outputs',
    ],
    'staged-v2-preflight-contract-shape',
  );
  if (
    stagedPreflight.kind !== 'apr-r4-e2p-public-pr-preflight-v2' ||
    stagedPreflight.authentication !== 'none' ||
    stagedPreflight.redirect !== 'error' ||
    stagedPreflight.base_ref !== 'main' ||
    stagedPreflight.payload_source_identity !== 'exact-workflow-action-payload-source-commit' ||
    stagedPreflight.authorization_value !== 'strict-canonical-manifest-json' ||
    stagedPreflight.authorization_manifest_kind !== 'apr-r4-e2p-authorization-manifest-v2'
  ) {
    fail('staged-v2-preflight-contract');
  }
  const stagedPreparation = parseJsonDocument(
    path.join(root, ...stagedPreparationRelative.split('/')),
    16_384,
  ).value;
  const stagedPreparationScript = readBounded(
    path.join(root, 'runtime', 'scripts', 'prepare-r4-trusted-proof-payload-current.sh'),
  ).toString('utf8');
  if (
    stagedPreparation.kind !== 'apr-r4-e2p-current-preparation-contract-v1' ||
    JSON.stringify(stagedPreparation.outputs) !==
      JSON.stringify([
        'prepared_root',
        'prepared_executable',
        'prepared_payload_sha256',
        'action_source_sha',
        'payload_source_sha',
        'payload_source_tree',
        'payload_build_discriminator',
      ]) ||
    stagedPreparation.payload_build_discriminator !== 'r4-w2' ||
    stagedPreparationScript.includes('--expected-payload-sha256') ||
    !stagedPreparationScript.includes('payload_sha256="$(sha256sum "$payload"') ||
    !stagedPreparationScript.includes('expected_source_sha') ||
    !stagedPreparationScript.includes('-p:PayloadSourceCommit=$expected_source_sha') ||
    !stagedPreparationScript.includes('-p:PayloadSourceTree=$source_tree') ||
    stagedPreparationScript.includes('trusted-proof-payload-receipt-v2.json') ||
    !stagedPreparationScript.includes('"$(wc -l < "$output_lines")" -eq 7')
  ) {
    fail('staged-v2-preparation-contract');
  }
  validateRepositorySecretRoutes(workflowsRoot);
  return true;
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
  try {
    checkR4TrustedProof();
    process.stdout.write('APR_R4_E3_POLICY_OK\n');
  } catch (error) {
    process.stderr.write(
      `${error instanceof Error ? error.message : 'APR_R4_E3_POLICY_INVALID'}\n`,
    );
    process.exitCode = 1;
  }
}
