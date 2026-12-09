import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const projectRoot = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '../..',
);
export const planningFiles = [
  'implementation-plan.md',
  'task-backlog.md',
  'architecture-decisions.md',
  'project-context.md',
  'performance-budget.md',
  'implementation-checklist.md',
];
export const sourceFiles = [
  'BUSINESS REQUIREMENTS DOCUMENT (BRD).md',
  'TECHNICAL SPECIFICATION.md',
  'ERD.md',
  'ERD.schema.json',
  'API SPECIFICATION.md',
  'ERD-VERIFICATION.md',
  'docs/BACKEND-DECISIONS.md',
  'docs/erd/DATA-DICTIONARY.md',
];

export function readDocuments(root = projectRoot) {
  return new Map(
    [...planningFiles, ...sourceFiles].map((name) => [
      name,
      readFileSync(resolve(root, name)),
    ]),
  );
}

const cells = (line) =>
  line
    .trim()
    .slice(1, -1)
    .split(/(?<!\\)\|/)
    .map((value) => value.trim());
const taskIds = (value) =>
  [...value.matchAll(/\[([A-Z]+-\d{3})\]/g)].map((match) => match[1]);
const sameSet = (a, b) =>
  a.length === b.length &&
  new Set(a).size === a.length &&
  a.every((value) => b.includes(value));

export function validatePlan(documents, root = projectRoot) {
  const errors = [];
  const require = (condition, message) => {
    if (!condition) errors.push(message);
  };
  const text = (name) => documents.get(name)?.toString('utf8') ?? '';
  for (const name of [...planningFiles, ...sourceFiles])
    require(documents.has(name), `Missing document: ${name}`);
  const backlog = text('task-backlog.md');
  const headings = [...backlog.matchAll(/^### ([A-Z]+-\d{3}) — (.+)$/gm)];
  const tasks = new Map();
  for (let i = 0; i < headings.length; i++) {
    const [heading, id] = headings[i];
    const body = backlog.slice(
      headings[i].index + heading.length,
      headings[i + 1]?.index ?? backlog.length,
    );
    require(!tasks.has(id), `Duplicate task: ${id}`);
    const attributes = [
      ...body.matchAll(/^- \*\*(\d+)\. [^\n]*?:\*\* (.*)$/gm),
    ];
    require(attributes.length === 16 &&
      attributes.every(
        (m, n) => Number(m[1]) === n + 1,
      ), `${id}: expected attributes 1..16 exactly once`);
    const dependency = attributes.find((m) => m[1] === '5');
    require(dependency !== undefined, `${id}: missing dependencies`);
    const stableId = attributes.find((m) => m[1] === '1')?.[2];
    require(stableId === id, `${id}: stable ID does not match heading`);
    const apiOperations = attributes.find((m) => m[1] === '10')?.[2] ?? '';
    const routes = [
      ...apiOperations.matchAll(/\b(GET|POST|PUT|PATCH|DELETE) (\/[^\s;.]+)/g),
    ].map((m) => `${m[1]} ${m[2]}`);
    tasks.set(id, { id, dependencies: taskIds(dependency?.[2] ?? ''), routes });
  }
  require(tasks.size === 110 &&
    headings.length === 110, 'Expected 110 unique detailed tasks');

  const index = backlog
    .split(/\r?\n/)
    .filter((line) => /^\| P\d{2} \| \[/.test(line))
    .map((line) => {
      const row = cells(line);
      return {
        phase: row[0],
        id: taskIds(row[1])[0],
        dependencies: row[3] === 'None' ? [] : row[3].split(/,\s*/),
        status: row[4],
      };
    });
  const positions = new Map(index.map((task, i) => [task.id, i]));
  const detailPositions = new Map(headings.map((m, i) => [m[1], i]));
  require(index.length === 110 &&
    positions.size === 110, 'Expected 110 unique index tasks');
  for (const row of index) {
    const task = tasks.get(row.id);
    require(task !== undefined, `Index task has no definition: ${row.id}`);
    require(['planned', 'in_progress', 'blocked', 'in_review', 'done'].includes(
      row.status,
    ), `${row.id}: invalid status`);
    require(sameSet(
      task?.dependencies ?? [],
      row.dependencies,
    ), `${row.id}: index/detail dependencies differ`);
    for (const dependency of task?.dependencies ?? []) {
      require(tasks.has(
        dependency,
      ), `${row.id}: unknown prerequisite ${dependency}`);
      require(positions.get(dependency) <
        positions.get(
          row.id,
        ), `${row.id}: index prerequisite ${dependency} is not earlier`);
      require(detailPositions.get(dependency) <
        detailPositions.get(
          row.id,
        ), `${row.id}: detailed prerequisite ${dependency} is not earlier`);
    }
  }
  const visited = new Set();
  const active = new Set();
  function visit(id) {
    if (active.has(id)) {
      errors.push(`Dependency cycle at ${id}`);
      return;
    }
    if (visited.has(id)) return;
    active.add(id);
    for (const dependency of tasks.get(id)?.dependencies ?? [])
      visit(dependency);
    active.delete(id);
    visited.add(id);
  }
  for (const id of tasks.keys()) visit(id);
  const release = new Set();
  const pending = ['REL-006'];
  while (pending.length) {
    const id = pending.pop();
    if (release.has(id)) continue;
    release.add(id);
    pending.push(...(tasks.get(id)?.dependencies ?? []));
  }
  for (const id of tasks.keys())
    if (id !== 'GROW-001')
      require(release.has(id), `Launch prerequisite omitted: ${id}`);
  require(!release.has(
    'GROW-001',
  ), 'Post-launch GROW-001 must not be a launch prerequisite');
  require(tasks
    .get('IAM-005')
    ?.dependencies.includes(
      'IAM-006',
    ), 'Registration must depend on shared JWT/session issuance');
  require(index.find((t) => t.id === 'HST-002')?.phase ===
    'P01', 'HST-002 must be an early P01 feasibility probe');

  const sourceOperations = new Set();
  let catalogRows = 0;
  for (const line of text('API SPECIFICATION.md').split(/\r?\n/)) {
    const match = /^\| (GET|POST|PUT|PATCH|DELETE) \| `([^`]+)` \|/.exec(line);
    if (!match) continue;
    catalogRows++;
    const paths = match[2].includes('{audience}')
      ? ['customer', 'staff'].map((a) => match[2].replace('{audience}', a))
      : [match[2]];
    for (const path of paths) {
      const key = `${match[1]} ${path}`;
      require(!sourceOperations.has(key), `Duplicate source operation: ${key}`);
      sourceOperations.add(key);
    }
  }
  const operationOwners = new Map();
  for (const line of backlog.split(/\r?\n/)) {
    const match =
      /^\| (GET|POST|PUT|PATCH|DELETE) \| `([^`]+)` \| \[([A-Z]+-\d{3})\]/.exec(
        line,
      );
    if (!match) continue;
    const key = `${match[1]} ${match[2]}`;
    require(!operationOwners.has(key), `Duplicate operation ownership: ${key}`);
    require(tasks.has(match[3]), `Unknown operation owner: ${match[3]}`);
    require(tasks
      .get(match[3])
      ?.routes.includes(
        key,
      ), `Operation absent from ${match[3]} definition: ${key}`);
    operationOwners.set(key, match[3]);
  }
  require(catalogRows === 279 &&
    sourceOperations.size ===
      286, 'Expected 279 catalog rows / 286 expanded operations');
  require(sameSet(
    [...sourceOperations],
    [...operationOwners.keys()],
  ), 'Source API and operation ownership differ');
  for (const task of tasks.values())
    for (const route of task.routes)
      require(operationOwners.get(route) ===
        task.id, `Detailed route ownership differs: ${task.id} ${route}`);

  let model;
  try {
    model = JSON.parse(text('ERD.schema.json'));
  } catch {
    errors.push('Canonical schema is not valid JSON');
  }
  const tableOwners = new Map();
  const tableSection =
    backlog
      .split('## Complete database migration ownership')[1]
      ?.split('## Complete API operation ownership')[0] ?? '';
  for (const line of tableSection.split(/\r?\n/)) {
    if (!/^\| [a-z_]+ \|/.test(line)) continue;
    const [name, domain, ownerCell, count] = cells(line);
    const owner = taskIds(ownerCell)[0];
    require(!tableOwners.has(name), `Duplicate table ownership: ${name}`);
    require(tasks.has(owner), `Unknown table owner: ${name}`);
    tableOwners.set(name, { domain, owner, columns: Number(count) });
  }
  const tables = model?.tables ?? [];
  const columns = tables.reduce((sum, table) => sum + table.columns.length, 0);
  const foreignKeys = tables.reduce(
    (sum, table) => sum + table.foreign_keys.length,
    0,
  );
  require(tables.length === 100 &&
    columns === 1054 &&
    foreignKeys ===
      190, 'Expected canonical 100 tables / 1054 columns / 190 FKs');
  require(sameSet(
    tables.map((t) => t.name),
    [...tableOwners.keys()],
  ), 'Canonical schema and table ownership differ');
  for (const table of tables) {
    const owner = tableOwners.get(table.name);
    require(owner?.columns === table.columns.length &&
      owner?.domain ===
        table.domain, `Table ownership metadata differs: ${table.name}`);
  }

  const baselines = [
    ...text('project-context.md').matchAll(
      /^\| \[([^\]]+)\]\([^)]+\) \| `([a-f0-9]{64})` \|$/gm,
    ),
  ];
  const expectedHashes = new Map(baselines.map((m) => [m[1], m[2]]));
  require(expectedHashes.size === 8, 'Expected eight frozen source hashes');
  const sourceHashes = {};
  for (const name of sourceFiles) {
    const hash = createHash('sha256')
      .update(documents.get(name) ?? '')
      .digest('hex');
    sourceHashes[name] = hash;
    require(expectedHashes.get(name) ===
      hash, `Frozen source changed: ${name}`);
  }
  let localLinks = 0;
  for (const name of planningFiles) {
    const content = text(name);
    let width;
    for (const line of content.split(/\r?\n/)) {
      if (!line.startsWith('|')) {
        width = undefined;
        continue;
      }
      const current = cells(line).length;
      width ??= current;
      require(current === width, `${name}: inconsistent Markdown table width`);
    }
    for (const match of content.matchAll(/\]\((?:<([^>]+)>|([^\s)]+))\)/g)) {
      const target = match[1] ?? match[2];
      if (/^(https?:|#)/.test(target)) continue;
      const path = decodeURIComponent(target.split('#')[0]);
      if (path) {
        localLinks++;
        require(existsSync(
          resolve(root, dirname(name), path),
        ), `${name}: missing local link ${path}`);
      }
      const taskMatch = /task-backlog\.md#([a-z]+-\d{3})$/.exec(target);
      if (taskMatch)
        require(tasks.has(
          taskMatch[1].toUpperCase(),
        ), `${name}: unknown task anchor ${taskMatch[1]}`);
    }
  }
  return {
    status: errors.length ? 'failed' : 'passed',
    counts: {
      tasks: tasks.size,
      releasePrerequisitesIncludingRelease: release.size,
      catalogRows,
      operations: operationOwners.size,
      tables: tables.length,
      columns,
      foreignKeys,
      sourceHashes: expectedHashes.size,
      localLinks,
    },
    excludedFromRelease: [...tasks.keys()].filter((id) => !release.has(id)),
    sourceHashes,
    errors,
    limitation:
      'Read-only document/ownership/dependency checks; no application, PostgreSQL, provider, performance or recovery qualification.',
  };
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  try {
    const result = validatePlan(readDocuments());
    console.log(JSON.stringify(result, null, 2));
    process.exitCode = result.status === 'passed' ? 0 : 1;
  } catch {
    console.error(
      'Planning validation could not read the companion documents. Run from the backend repository with the approved documents in its parent directory.',
    );
    process.exitCode = 1;
  }
}
