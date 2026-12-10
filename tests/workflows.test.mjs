import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const root = join(import.meta.dirname, '..');

const read = (path) => readFileSync(join(root, path), 'utf8');

const hookRev = (config) => {
  const block =
    /-\s*repo:\s*https:\/\/github\.com\/zizmorcore\/zizmor-pre-commit\s*\n\s*rev:\s*v([\d.]+)/u;
  const found = config.match(block);
  assert.ok(found, 'no zizmor-pre-commit repo with a rev in .pre-commit-config.yaml');
  return found[1];
};

const ZIZMOR_WORKFLOW = '.github/workflows/zizmor.yml';

const versionStep = (workflow) => {
  const input =
    /uses:\s*zizmorcore\/zizmor-action@[\da-f]{40}[^\n]*\n\s*with:\s*\n\s*version:\s*\$\{\{\s*steps\.([\w-]+)\.outputs\.version\s*\}\}[ \t]*\n/u;
  const found = workflow.match(input);
  assert.ok(
    found,
    `the zizmor-action step in ${ZIZMOR_WORKFLOW} does not take its version from a step output`,
  );
  const id = found[1];
  const step = workflow
    .slice(0, found.index)
    .split(/\n {6}- /u)
    .find((block) => new RegExp(`\\n {8}id: ${id}[ \\t]*\\n`, 'u').test(block));
  assert.ok(step, `no step with id ${id} runs before zizmor-action in ${ZIZMOR_WORKFLOW}`);
  return step;
};

test('the zizmor the workflow runs is read from the hook, never written twice', () => {
  const workflow = read(ZIZMOR_WORKFLOW);
  const step = versionStep(workflow);

  assert.match(step, /\.pre-commit-config\.yaml/u, 'the version step does not read the hook');
  assert.match(step, /zizmorcore\/zizmor-pre-commit/u, 'the version step names no zizmor hook');
  assert.doesNotMatch(
    workflow,
    /\bversion:\s*["']?v?\d/u,
    `${ZIZMOR_WORKFLOW} writes a zizmor version of its own. Dependabot moves the hook and ` +
      'never this file, so a second copy is a pull request that can never pass.',
  );
});

test('the hook rev is still a release tag the workflow can read', () => {
  assert.match(hookRev(read('.pre-commit-config.yaml')), /^\d+\.\d+\.\d+$/u);
  assert.match(read(ZIZMOR_WORKFLOW), /zizmorcore\/zizmor-action@[\da-f]{40}/u);
});

test('ci.yml runs on a push to main, so a release merge commit has Test and Lint', () => {
  assert.match(
    read('.github/workflows/ci.yml'),
    /\n {2}push:\n {4}branches: \[main\]/u,
    'ci.yml does not run on a push to main, and the development ruleset requires Test and ' +
      'Lint. The fast forward after a release waits for checks that commit never gets.',
  );
});

const gating = {
  CodeQL: '.github/workflows/codeql.yml',
  zizmor: '.github/workflows/zizmor.yml',
  'osv-scanner': '.github/workflows/osv-scanner.yml',
};

const pullRequestBlock = (workflow, file) => {
  const found = workflow.match(/\n {2}pull_request:[^\n]*\n((?: {4,}[^\n]*\n)*)/u);
  assert.ok(found, `${file} has no pull_request trigger, so it cannot report on one`);
  return found[1];
};

for (const [tool, file] of Object.entries(gating)) {
  test(`${tool} runs on every pull request, because the merge rule waits for it`, () => {
    assert.doesNotMatch(
      pullRequestBlock(read(file), file),
      /paths:/u,
      `${file} filters which pull requests it runs on, and the code scanning rule ` +
        `names ${tool}. Every pull request the filter skips waits for an analysis ` +
        'that never arrives.',
    );
  });
}

for (const [tool, file] of Object.entries(gating)) {
  test(`${tool} runs on a push to main, so a release merge commit has results`, () => {
    assert.match(
      read(file),
      /\n {2}push:\n {4}branches: \[main\]/u,
      `${file} does not run on a push to main, and the code scanning rule names ${tool}. ` +
        'The fast forward after a release waits for results that commit never gets.',
    );
  });
}

test('every osv-scanner call keeps its exit code, so a finding reaches the upload', () => {
  const calls = read('.github/workflows/osv-scanner.yml')
    .split('\n')
    .filter((line) => /^\s*\.\/osv-scanner scan\b/u.test(line));

  assert.ok(calls.length > 0, 'no ./osv-scanner scan call in osv-scanner.yml');
  for (const call of calls) {
    assert.match(
      call,
      /\|\| code=\$\?$/u,
      `"${call.trim()}" lets -e end the step on a finding, so no analysis is published ` +
        'and the code scanning rule waits for one forever.',
    );
  }
});

test('the merge workflow names every tool that gates it', () => {
  const workflow = read('.github/workflows/dependabot-auto-merge.yml');

  for (const tool of Object.keys(gating)) {
    assert.ok(
      workflow.includes(tool),
      `dependabot-auto-merge.yml does not mention ${tool}, which gates the merge it queues.`,
    );
  }
});

const NPM_ACTION = '.github/actions/install-npm/action.yml';
const SETUP_NODE = /^[ \t]*- uses: actions\/setup-node@/gmu;
const INSTALL_NPM = /^[ \t]*(?:- )?uses: \.\/\.github\/actions\/install-npm[ \t]*$/gmu;

test('every job that sets up node installs the pinned npm right after', () => {
  const dir = join(root, '.github', 'workflows');
  let setups = 0;

  for (const name of readdirSync(dir)) {
    const yaml = readFileSync(join(dir, name), 'utf8');
    const kinds = [
      ...[...yaml.matchAll(SETUP_NODE)].map(({ index }) => ({ index, kind: 'setup-node' })),
      ...[...yaml.matchAll(INSTALL_NPM)].map(({ index }) => ({ index, kind: 'install-npm' })),
    ]
      .toSorted((a, b) => a.index - b.index)
      .map(({ kind }) => kind);
    const nodeSetups = kinds.filter((kind) => kind === 'setup-node').length;

    assert.deepEqual(
      kinds,
      Array.from({ length: nodeSetups }, () => ['setup-node', 'install-npm']).flat(),
      `${name} does not follow each setup-node step with one call of ./.github/actions/install-npm: ` +
        'a job that sets up node without the pinned npm runs the npm node ships instead.',
    );
    assert.doesNotMatch(
      yaml,
      /NPM_VERSION|NPM_INTEGRITY/u,
      `${name} pins npm itself, and the one pin lives in ${NPM_ACTION}, so two copies would drift.`,
    );
    setups += nodeSetups;
  }

  assert.ok(setups > 0, 'no actions/setup-node step found in .github/workflows');
});

test('the npm pin is written once, as a version and its registry integrity', () => {
  const action = read(NPM_ACTION);
  const versions = [...action.matchAll(/^[ \t]*NPM_VERSION: (\S+)[ \t]*$/gmu)].map(
    ([, value]) => value,
  );
  const integrities = [...action.matchAll(/^[ \t]*NPM_INTEGRITY: (\S+)[ \t]*$/gmu)].map(
    ([, value]) => value,
  );

  assert.match(
    action,
    /^[ \t]*using: composite[ \t]*$/mu,
    `${NPM_ACTION} is no longer a composite action`,
  );
  assert.equal(versions.length, 1, `${NPM_ACTION} sets NPM_VERSION ${versions.length} times`);
  assert.match(
    versions[0],
    /^\d+\.\d+\.\d+$/u,
    `NPM_VERSION ${versions[0]} is not one exact release, so the integrity beside it cannot describe it`,
  );
  assert.equal(
    integrities.length,
    1,
    `${NPM_ACTION} sets NPM_INTEGRITY ${integrities.length} times`,
  );
  assert.match(
    integrities[0],
    /^sha512-[A-Za-z0-9+/]{86}==$/u,
    'NPM_INTEGRITY is not a sha512 integrity as the registry publishes it, the only form the step ' +
      'computes from the tarball to compare against',
  );
});

const WORKFLOWS = join(root, '.github', 'workflows');
const VERSION_ACTION = '.github/actions/playwright-version/action.yml';
const PLAYWRIGHT_IMAGE =
  /^ {4}container:\n {6}image: mcr\.microsoft\.com\/playwright:v\$\{\{ needs\.([\w-]+)\.outputs\.version \}\}-noble\n/mu;

const jobsOf = (yaml, file) => {
  const start = yaml.indexOf('\njobs:\n');
  assert.ok(start !== -1, `${file} has no jobs`);
  const body = yaml.slice(start + '\njobs:\n'.length);
  const heads = [...body.matchAll(/^ {2}([\w-]+):\n/gmu)];
  return new Map(
    heads.map((head, i) => [head[1], body.slice(head.index, heads[i + 1]?.index ?? body.length)]),
  );
};

const needsOf = (job) => {
  const found = job.match(/^ {4}needs: (?:\[([^\]\n]*)\]|([\w-]+))[ \t]*$/mu);
  if (!found) {
    return [];
  }
  return (found[1] ?? found[2]).split(',').map((need) => need.trim());
};

const e2eJobs = () =>
  readdirSync(WORKFLOWS).flatMap((file) => {
    const jobs = jobsOf(readFileSync(join(WORKFLOWS, file), 'utf8'), file);
    return [...jobs]
      .filter(([, job]) => /\bnpm run test:e2e\b/u.test(job))
      .map(([id, job]) => ({ file, id, job, jobs }));
  });

test('no workflow installs browsers or their system packages on the runner', () => {
  for (const file of readdirSync(WORKFLOWS)) {
    assert.doesNotMatch(
      readFileSync(join(WORKFLOWS, file), 'utf8'),
      /playwright install/u,
      `${file} runs playwright install. Its --with-deps half is apt against the runner's ` +
        'mirror, which has hung a job for over fifteen minutes; the Playwright image ships ' +
        'both the system packages and the browsers.',
    );
  }
});

test('every job that runs the e2e tests runs in the Playwright image the lockfile names', () => {
  const found = e2eJobs();
  assert.ok(found.length > 0, 'no job in .github/workflows runs npm run test:e2e');

  for (const { file, id, job, jobs } of found) {
    const image = job.match(PLAYWRIGHT_IMAGE);
    assert.ok(
      image,
      `job ${id} in ${file} runs the e2e tests outside mcr.microsoft.com/playwright, or names ` +
        'its tag by hand. A tag that is not read from package-lock.json misses every ' +
        'Dependabot bump of @playwright/test, and the browsers in the image stop matching.',
    );
    const source = image[1];
    assert.ok(
      needsOf(job).includes(source),
      `job ${id} in ${file} reads needs.${source} without needing it`,
    );
    const reader = jobs.get(source);
    assert.ok(reader, `${file} has no job ${source} for ${id} to read the version from`);
    const step = reader.match(
      /^ {6}- id: ([\w-]+)\n {8}uses: \.\/\.github\/actions\/playwright-version[ \t]*$/mu,
    );
    assert.ok(step, `job ${source} in ${file} does not call ./${VERSION_ACTION}`);
    assert.match(
      reader,
      new RegExp(
        `^ {4}outputs:\\n {6}version: \\$\\{\\{ steps\\.${step[1]}\\.outputs\\.version \\}\\}$`,
        'mu',
      ),
      `job ${source} in ${file} does not publish the version its ${step[1]} step read`,
    );
  }
});

test('the required Test job runs even when the version it needs could not be read', () => {
  const job = jobsOf(read('.github/workflows/ci.yml'), 'ci.yml').get('test');
  assert.ok(job, 'ci.yml has no test job');
  assert.ok(needsOf(job).length > 0, 'the test job no longer needs the version job');
  assert.match(
    job,
    /^ {4}if: \$\{\{ !cancelled\(\) \}\}$/mu,
    'a job skipped because a job it needs failed reports success, and the rulesets accept that ' +
      'for Test, so a lockfile the version job cannot read would merge untested.',
  );
});

test('the version the image is chosen by is read from the lockfile and checked', () => {
  const action = read(VERSION_ACTION);
  assert.match(action, /package-lock\.json/u);
  assert.match(action, /node_modules\/playwright-core/u);
  assert.match(
    action,
    /\^\[0-9\]\+\\\.\[0-9\]\+\\\.\[0-9\]\+\$/u,
    `${VERSION_ACTION} does not hold the version to X.Y.Z before it becomes an image tag`,
  );
});

test('the lockfile resolves one Playwright version, which the image tag is read from', () => {
  const { packages } = JSON.parse(read('package-lock.json'));
  const core = packages['node_modules/playwright-core']?.version;
  assert.match(String(core), /^\d+\.\d+\.\d+$/u);
  assert.equal(
    packages['node_modules/@playwright/test']?.version,
    core,
    '@playwright/test, which Dependabot moves, and playwright-core, whose browsers the image ' +
      'carries, resolve to different versions',
  );
});
