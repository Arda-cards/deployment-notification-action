const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { DEFAULT_FINAL_PURPOSE, parseUserMap, parsePrNumber } = require('./lib');
const { getOctokit, notice, warning } = require('./vendor/actions-toolkit/core.cjs');

const DEFAULT_BRANCH = 'main';

function createLogger(title) {
  return {
    warn: (message) => warning(message, { title }),
    notice,
  };
}

function githubClient(token) {
  const octokit = getOctokit(token, { userAgent: 'arda-deploy-notify' });
  octokit.hook.before('request', ({ headers }) => {
    headers['x-github-api-version'] = '2022-11-28';
  });
  return octokit;
}

async function withGitHub({ repository, token, warn }, operation, fallback, request) {
  try {
    const [owner, repo] = repository.split('/');
    return await request(githubClient(token), { owner, repo });
  } catch (err) {
    warn(`GitHub ${operation} failed: ${err.message}`);
    return fallback;
  }
}

async function fetchPrForCommit({ repository, sha, token, warn = () => {} }) {
  if (!sha) return null;
  return withGitHub({ repository, token, warn }, 'commit pull request lookup', null, async (octokit, repo) => {
    const { data } = await octokit.rest.repos.listPullRequestsAssociatedWithCommit({ ...repo, commit_sha: sha });
    const pr = data[0];
    if (!pr) return null;
    return {
      number: pr.number,
      title: pr.title ?? '',
      url: pr.html_url,
      author: pr.user?.login ?? null,
    };
  });
}

async function fetchRelease({ repository, tag, token, warn }) {
  const [owner, repo] = repository?.split('/') ?? [];
  if (!tag || !token || !owner || !repo) return null;

  try {
    const { data } = await githubClient(token).rest.repos.getReleaseByTag({ owner, repo, tag });
    return { body: data.body ?? '', url: data.html_url };
  } catch (err) {
    if (err.status !== 404) warn(`GitHub release lookup failed: ${err.message}`);
    return null;
  }
}

function readUserMap(workspace, relativePath) {
  try {
    return parseUserMap(readFileSync(join(workspace, relativePath), 'utf8'));
  } catch {
    return {};
  }
}

const FRONTIER_LOOKBACK = 20;

async function latestActiveDeploymentStatus({ repository, deploymentId, token, warn }) {
  return withGitHub({ repository, token, warn }, 'deployment status lookup', null, async (octokit, repo) => {
    const pages = octokit.paginate.iterator(octokit.rest.repos.listDeploymentStatuses, {
      ...repo, deployment_id: deploymentId, per_page: 100,
    });
    for await (const { data } of pages) {
      const status = data.find(({ state }) => state !== 'inactive');
      if (status) return status.state;
    }
    return null;
  });
}

async function lastSuccessfulPurposeSha({ repository, purpose, excludeShas, token, warn }) {
  const deployments = await withGitHub(
    { repository, token, warn }, 'deployment lookup', [],
    async (octokit, repo) => {
      const { data } = await octokit.rest.repos.listDeployments({
        ...repo, environment: purpose, per_page: FRONTIER_LOOKBACK,
      });
      return data;
    },
  );
  for (const deployment of deployments) {
    if (excludeShas.includes(deployment.sha)) continue;
    const status = await latestActiveDeploymentStatus({ repository, deploymentId: deployment.id, token, warn });
    if (status === 'success') return deployment.sha;
  }
  return null;
}

async function lastSuccessfulRunSha({ repository, workflowFile, branch, excludeShas, token, warn }) {
  return withGitHub({ repository, token, warn }, 'successful workflow run lookup', null, async (octokit, repo) => {
    const { data } = await octokit.rest.actions.listWorkflowRuns({
      ...repo, workflow_id: workflowFile, status: 'success', per_page: FRONTIER_LOOKBACK,
    });
    const run = data.workflow_runs.find(
      (candidate) => candidate.event !== 'workflow_run' &&
        candidate.head_branch === branch && !excludeShas.includes(candidate.head_sha),
    );
    return run?.head_sha || null;
  });
}

async function lastSuccessfulDeploySha({
  repository,
  workflowFile,
  purpose = DEFAULT_FINAL_PURPOSE,
  branch = DEFAULT_BRANCH,
  excludeShas = [],
  token,
  warn = () => {},
}) {
  return (
    (await lastSuccessfulPurposeSha({ repository, purpose, excludeShas, token, warn })) ||
    (await lastSuccessfulRunSha({ repository, workflowFile, branch, excludeShas, token, warn }))
  );
}

async function compareCommits({ repository, base, head = DEFAULT_BRANCH, token, warn = () => {} }) {
  const commits = await withGitHub({ repository, token, warn }, 'commit comparison', [], (octokit, repo) => (
    octokit.paginate(
      octokit.rest.repos.compareCommitsWithBasehead,
      { ...repo, basehead: `${base}...${head}`, per_page: 100 },
      ({ data }) => Array.isArray(data) ? data : data.commits,
    )
  ));
  return commits.map((entry) => {
    const subject = String(entry.commit?.message || '').split('\n')[0];
    return {
      sha: entry.sha,
      shortSha: String(entry.sha).slice(0, 7),
      login: entry.author?.login || null,
      authorName: entry.commit?.author?.name || null,
      subject,
      committedAt: entry.commit?.committer?.date || entry.commit?.author?.date || null,
      htmlUrl: entry.html_url || null,
      prNumber: parsePrNumber(subject),
    };
  });
}

async function runJobs({ repository, runId, token, warn = () => {} }) {
  if (!runId) return [];
  const jobs = await withGitHub({ repository, token, warn }, 'workflow job lookup', [], (octokit, repo) => (
    octokit.paginate(octokit.rest.actions.listJobsForWorkflowRun, { ...repo, run_id: runId, per_page: 100 })
  ));
  return jobs.map((job) => ({
    id: job.id,
    name: job.name ?? '',
    status: job.status ?? null,
    conclusion: job.conclusion ?? null,
    createdAt: job.created_at ?? null,
    startedAt: job.started_at ?? null,
    completedAt: job.completed_at ?? null,
  }));
}

async function awaitingApprovalPurposes({ repository, runId, token, warn = () => {} }) {
  if (!runId) return [];
  return withGitHub({ repository, token, warn }, 'pending deployment lookup', [], async (octokit, repo) => {
    const { data } = await octokit.rest.actions.getPendingDeploymentsForRun({ ...repo, run_id: runId });
    return data.map((pending) => String(pending?.environment?.name ?? '').toLowerCase()).filter(Boolean);
  });
}

module.exports = {
  DEFAULT_BRANCH,
  createLogger,
  fetchPrForCommit,
  fetchRelease,
  readUserMap,
  lastSuccessfulDeploySha,
  compareCommits,
  runJobs,
  awaitingApprovalPurposes,
};
