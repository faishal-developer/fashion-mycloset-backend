import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readDocuments, validatePlan } from './verify-plan.mjs';

const baseline = readDocuments();
function changed(name, edit) {
  const documents = new Map(baseline);
  const before = documents.get(name).toString('utf8');
  const after = edit(before);
  assert.notEqual(after, before, 'Mutation must change the fixture');
  documents.set(name, Buffer.from(after));
  return validatePlan(documents);
}
function rejects(result, pattern) {
  assert.equal(result.status, 'failed');
  assert.ok(
    result.errors.some((message) => pattern.test(message)),
    JSON.stringify(result.errors),
  );
}

test('corrected baseline covers every launch task, API operation and table', () => {
  const result = validatePlan(baseline);
  assert.equal(result.status, 'passed', JSON.stringify(result.errors));
  assert.equal(result.counts.releasePrerequisitesIncludingRelease, 109);
  assert.deepEqual(result.excludedFromRelease, ['GROW-001']);
});
test('rejects the original release-chain omissions even with unchanged endpoint counts', () => {
  rejects(
    changed('task-backlog.md', (text) =>
      text.replace(/^- \*\*5\. Dependencies:\*\* .*$/gm, (line) =>
        line.includes('[REP-004]') && line.includes('[ENG-007]')
          ? '- **5. Dependencies:** [REP-004](task-backlog.md#rep-004), [ENG-007](task-backlog.md#eng-007), [CACHE-002](task-backlog.md#cache-002), [IAM-011](task-backlog.md#iam-011), [CFG-002](task-backlog.md#cfg-002)'
          : line,
      ),
    ),
    /Launch prerequisite omitted/,
  );
});
test('rejects cyclic dependencies', () => {
  rejects(
    changed('task-backlog.md', (text) =>
      text.replace(
        '- **5. Dependencies:** None; source baseline must be accessible.',
        '- **5. Dependencies:** [REL-006](task-backlog.md#rel-006)',
      ),
    ),
    /Dependency cycle/,
  );
});
test('rejects task-index disagreement', () => {
  rejects(
    changed('task-backlog.md', (text) =>
      text.replace(
        '| critical | GOV-001 | planned |',
        '| critical | FND-001 | planned |',
      ),
    ),
    /index\/detail dependencies differ/,
  );
});
test('rejects a changed source even when its structure is unchanged', () => {
  rejects(
    changed('BUSINESS REQUIREMENTS DOCUMENT (BRD).md', (text) => `${text}\n`),
    /Frozen source changed/,
  );
});
test('rejects duplicate API ownership', () => {
  rejects(
    changed(
      'task-backlog.md',
      (text) =>
        `${text}\n| GET | \x60/session/csrf\x60 | [IAM-002](task-backlog.md#iam-002) |\n`,
    ),
    /Duplicate operation ownership/,
  );
});
test('rejects missing table ownership', () => {
  rejects(
    changed('task-backlog.md', (text) =>
      text.replace(/^\| users \|.*\r?\n/m, ''),
    ),
    /table ownership differ/,
  );
});
test('rejects missing registration issuance dependency', () => {
  rejects(
    changed('task-backlog.md', (text) =>
      text.replace(
        /(### IAM-005[\s\S]*?\*\*5\. Dependencies:\*\* [^\n]*)/,
        (line) => line.replace(', [IAM-006](task-backlog.md#iam-006)', ''),
      ),
    ),
    /Registration must depend/,
  );
});
test('rejects broken document links', () => {
  rejects(
    changed(
      'project-context.md',
      (text) => `${text}\n[missing](missing-governance-file.md)\n`,
    ),
    /missing local link/,
  );
});
