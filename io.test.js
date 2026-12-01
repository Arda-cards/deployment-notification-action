const {
  awaitingApprovalPurposes, compareCommits, fetchPrForCommit, lastSuccessfulDeploySha, runJobs,
} = require('./io');
const { buildDeployMessage, buildProdAnnouncement } = require('./lib');
const { fetchMessageArgs } = require('./notify');

jest.mock('./vendor/actions-toolkit/core.cjs', () => {
  const toolkit = jest.requireActual('./vendor/actions-toolkit/core.cjs');
  return {
    ...toolkit,
    getOctokit: (token, options) => toolkit.getOctokit(token, {
      ...options,
      request: { fetch: globalThis.fetch },
    }),
  };
});

const repository = 'org/repo';
const token = 'test-token';
const prefix = `/repos/${repository}`;

function mockGitHub(pages) {
  return jest.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
    const { pathname, search } = new URL(url);
    const { data, next, status = 200 } = pages[pathname + search];
    const headers = { 'content-type': 'application/json' };
    if (next) headers.link = `<https://api.github.com${next}>; rel="next"`;
    const response = new Response(JSON.stringify(data), { headers, status });
    Object.defineProperty(response, 'url', { value: url });
    return response;
  });
}

afterEach(() => jest.restoreAllMocks());

test('uses the last successful deployment after skipping inactive statuses', async () => {
  const statusPath = `${prefix}/deployments/1/statuses?per_page=100`;
  const fetch = mockGitHub({
    [`${prefix}/deployments?environment=prod&per_page=20`]: {
      data: [{ id: 3, sha: 'current' }, { id: 2, sha: 'failed' }, { id: 1, sha: 'baseline' }],
    },
    [`${prefix}/deployments/2/statuses?per_page=100`]: {
      data: [{ state: 'inactive' }, { state: 'failure' }, { state: 'success' }],
    },
    [statusPath]: { data: [{ state: 'inactive' }], next: `${statusPath}&page=2` },
    [`${statusPath}&page=2`]: { data: [{ state: 'success' }] },
  });

  await expect(lastSuccessfulDeploySha({ repository, token, excludeShas: ['current'] })).resolves.toBe('baseline');
  expect(fetch).toHaveBeenCalledTimes(4);
});

test.each([
  [[{ event: 'push', head_branch: 'main', head_sha: 'deployed' }], 'deployed'],
  [[], null],
])('skips workflow_run heads in the baseline fallback', async (olderRuns, expected) => {
  mockGitHub({
    [`${prefix}/deployments?environment=prod&per_page=20`]: { data: [] },
    [`${prefix}/actions/workflows/deploy.yaml/runs?status=success&per_page=20`]: {
      data: {
        workflow_runs: [
          { event: 'workflow_run', head_branch: 'main', head_sha: 'undeployed' },
          ...olderRuns,
        ],
      },
    },
  });

  await expect(lastSuccessfulDeploySha({ repository, token, workflowFile: 'deploy.yaml' })).resolves.toBe(expected);
});

test('shows the sole human change and keeps the deployed head link in both messages', async () => {
  const commitSha = 'bbbbbbb123';
  const serverUrl = 'https://github.com';
  const repoUrl = `${serverUrl}/${repository}`;
  mockGitHub({
    [`${prefix}/deployments?environment=prod&per_page=20`]: { data: [{ id: 1, sha: 'base' }] },
    [`${prefix}/deployments/1/statuses?per_page=100`]: { data: [{ state: 'success' }] },
    [`${prefix}/compare/base...${commitSha}?per_page=100`]: {
      data: {
        commits: [
          { sha: 'aaaaaaa123', author: { login: 'alice' }, commit: { message: 'Fix checkout (#42)' } },
          { sha: commitSha, commit: { message: '[changelog-assembly] Update release notes' } },
        ],
      },
    },
  });

  const args = await fetchMessageArgs({ repository, serverUrl, commitSha, githubToken: token }, 'prod');
  for (const buildMessage of [buildDeployMessage, buildProdAnnouncement]) {
    const { text, blocks } = buildMessage({ ...args, purposes: [{ name: 'prod', status: 'success' }] });
    const change = `<${repoUrl}/pull/42|#42 Fix checkout>`;
    expect(text).toContain(change);
    expect(blocks[1].text.text).toBe(`*${change}*\n@alice`);
    expect(blocks.at(-1).elements[0].text).toContain(`<${repoUrl}/commit/${commitSha}|bbbbbbb>`);
  }
});

test('returns comparison commits from every page in chronological order', async () => {
  const path = `${prefix}/compare/base...head?per_page=100`;
  const commits = Array.from({ length: 251 }, (_, index) => ({ sha: `commit-${index}` }));
  const page = (start, end) => ({
    url: `https://api.github.com${path}`,
    total_commits: commits.length,
    commits: commits.slice(start, end),
  });
  mockGitHub({
    [path]: { data: page(0, 100), next: `${path}&page=2` },
    [`${path}&page=2`]: { data: page(100, 200), next: `${path}&page=3` },
    [`${path}&page=3`]: { data: page(200) },
  });

  const changes = await compareCommits({ repository, token, base: 'base', head: 'head' });
  expect(changes.map(({ sha }) => sha)).toEqual(commits.map(({ sha }) => sha));
});

test('includes deployment jobs that appear after the first page', async () => {
  const path = `${prefix}/actions/runs/42/jobs?per_page=100`;
  const earlyJobs = Array.from({ length: 100 }, (_, index) => ({ name: `build-${index}`, status: 'completed' }));
  const deploy = { id: 101, name: 'deploy (prod)', status: 'in_progress', started_at: '2026-12-01T12:00:00Z' };
  mockGitHub({
    [path]: { data: { total_count: 101, jobs: earlyJobs }, next: `${path}&page=2` },
    [`${path}&page=2`]: { data: { total_count: 101, jobs: [deploy] } },
  });

  const jobs = await runJobs({ repository, token, runId: '42' });
  expect(jobs).toHaveLength(101);
  expect(jobs.at(-1)).toMatchObject({
    id: 101, name: deploy.name, status: deploy.status, startedAt: deploy.started_at,
  });
});

test('warns and discards partial job results when a later page fails', async () => {
  const path = `${prefix}/actions/runs/42/jobs?per_page=100`;
  const warn = jest.fn();
  mockGitHub({
    [path]: { data: { total_count: 2, jobs: [{ id: 1 }] }, next: `${path}&page=2` },
    [`${path}&page=2`]: { data: { message: 'Service unavailable' }, status: 503 },
  });

  await expect(runJobs({ repository, token, runId: '42', warn })).resolves.toEqual([]);
  expect(warn).toHaveBeenCalledWith(expect.stringContaining('GitHub workflow job lookup failed'));
});

test('reads the first pull request associated with a commit', async () => {
  const pr = { number: 123, title: 'Deploy updates', html_url: 'https://github.com/org/repo/pull/123' };
  mockGitHub({
    [`${prefix}/commits/abc/pulls`]: { data: [{ ...pr, user: { login: 'dev' } }, { number: 456 }] },
  });

  await expect(fetchPrForCommit({ repository, sha: 'abc', token })).resolves.toEqual({
    number: 123, title: pr.title, url: pr.html_url, author: 'dev',
  });
});

test('returns the normalized purposes of pending deployments', async () => {
  mockGitHub({
    [`${prefix}/actions/runs/42/pending_deployments`]: {
      data: [{ environment: { name: 'Stage' } }, { environment: { name: 'PROD' } }, {}],
    },
  });

  await expect(awaitingApprovalPurposes({ repository, token, runId: '42' })).resolves.toEqual(['stage', 'prod']);
});
