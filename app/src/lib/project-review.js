import api, { route } from '@forge/api';
import { collectMeritReport } from './merit-report';

/**
 * Merit Review for a project.
 *
 * This is the portfolio surface: read the open work in one Jira project and
 * return a Merit Report for each item, sorted so broken claims are read first.
 *
 * It deliberately does NOT show a wall of dashboards. The useful summary is a
 * single number — the merit rate — plus the three groups of work: unmerited,
 * at risk, merited. A reader can stop at the list of broken claims and know
 * exactly what to look at.
 *
 * Work is bounded for two reasons:
 *   - a resolver has a request time budget, and every report costs graph calls;
 *   - a review is meant to be answered now, not queued as a batch job.
 * The newest updated open items are checked first; when there are more open
 * items than the limit, the result says so explicitly rather than implying it
 * reviewed the whole project.
 */
export async function reviewProject({ cloudId, projectKey, limit = 8 } = {}) {
  const safeLimit = normalizeLimit(limit);
  const result = {
    ok: false,
    projectKey: projectKey ?? null,
    checkedAt: new Date().toISOString(),
    limit: safeLimit,
    openItemsFound: 0,
    truncated: false,
    reports: [],
    counts: { merited: 0, atRisk: 0, unmerited: 0, total: 0 },
    meritRate: null,
    problems: [],
  };

  const normalizedProject = String(projectKey ?? '')
    .trim()
    .toUpperCase();
  if (!normalizedProject) {
    result.problems.push('Enter a project key, for example PLAT.');
    return result;
  }

  if (!cloudId) {
    result.problems.push('No cloudId in the invocation context.');
    return result;
  }

  const search = await findOpenIssues(normalizedProject, safeLimit);
  if (!search.ok) {
    result.problems.push(search.error);
    return result;
  }

  result.projectKey = normalizedProject;
  result.openItemsFound = search.keys.length;
  result.truncated = search.total > search.keys.length;

  if (search.keys.length === 0) {
    result.ok = true;
    result.meritRate = null;
    return result;
  }

  // Reports are built with limited concurrency. Each report fans out to four
  // graph sources, so a small pool keeps the total call count reasonable.
  const reports = [];
  for (let index = 0; index < search.keys.length; index += REVIEW_CONCURRENCY) {
    const slice = search.keys.slice(index, index + REVIEW_CONCURRENCY);
    const batch = await Promise.all(
      slice.map(async (issueKey) => {
        try {
          return await collectMeritReport({ cloudId, issueKey });
        } catch (error) {
          return {
            ok: false,
            issues: [],
            problems: [`${issueKey}: ${error.message}`],
          };
        }
      })
    );
    reports.push(...batch);
  }

  for (const report of reports) {
    if (!report.ok) {
      result.problems.push(...(report.problems ?? ['A report failed.']));
    }
  }

  const usable = reports.filter((report) => report.ok);
  const sorted = [...usable].sort(compareReports);

  result.reports = sorted;
  result.counts = {
    merited: usable.filter((report) => report.verdict.key === 'merited').length,
    atRisk: usable.filter((report) => report.verdict.key === 'at_risk').length,
    unmerited: usable.filter((report) => report.verdict.key === 'unmerited')
      .length,
    total: usable.length,
  };
  result.meritRate =
    usable.length > 0
      ? Math.round((result.counts.merited / usable.length) * 100)
      : null;
  result.ok = usable.length > 0;

  if (usable.length === 0) {
    result.problems.push('None of the open work items could be reviewed.');
  }

  return result;
}

const REVIEW_CONCURRENCY = 3;
const REVIEW_LIMIT = 8;

/**
 * A resolver payload is untrusted input. Keep the review bounded no matter
 * what the caller asks for, and fall back to the product default otherwise.
 */
function normalizeLimit(value) {
  if (value === null || value === undefined || value === '') {
    return REVIEW_LIMIT;
  }
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) {
    return REVIEW_LIMIT;
  }
  return Math.min(Math.max(Math.floor(parsed), 1), REVIEW_LIMIT);
}

/**
 * Reads the open work items for a project, newest activity first.
 *
 * The search is bounded to limit + 1 rows. The extra row is only used to learn
 * whether more open work exists without counting the whole project; the review
 * can then say "8 open items checked" and tell the reader more exist.
 */
async function findOpenIssues(projectKey, limit) {
  // Project keys in JQL are identifiers. Restrict to letters/digits/hyphen so a
  // typed value can never be interpreted as JQL syntax.
  if (!/^[A-Z0-9][A-Z0-9_-]*$/.test(projectKey)) {
    return {
      ok: false,
      keys: [],
      total: 0,
      error: `“${projectKey}” is not a valid project key.`,
    };
  }

  const jql = `project = ${projectKey} AND statusCategory != Done ORDER BY updated DESC`;
  const params = [
    `jql=${encodeURIComponent(jql)}`,
    `maxResults=${limit + 1}`,
    'fields=summary',
    'fields=status',
  ].join('&');

  try {
    const response = await api
      .asUser()
      .requestJira(route([`/rest/api/3/search/jql?${params}`]));

    if (!response.ok) {
      const text = await response.text();
      return {
        ok: false,
        keys: [],
        total: 0,
        error: `Jira search failed: HTTP ${response.status} ${text.slice(0, 200)}`,
      };
    }

    const body = await response.json();
    if (!Array.isArray(body.issues)) {
      return {
        ok: false,
        keys: [],
        total: 0,
        error: 'Jira search returned an unexpected response.',
      };
    }
    const issues = body.issues;
    const keys = issues.map((issue) => issue.key).filter(Boolean);
    const truncated = keys.length > limit;

    return {
      ok: true,
      keys: truncated ? keys.slice(0, limit) : keys,
      total: keys.length,
      truncated,
    };
  } catch (error) {
    return {
      ok: false,
      keys: [],
      total: 0,
      error: error.message,
    };
  }
}

/**
 * Ordering is the product opinion:
 *
 *   1. Unmerited first — these have a broken claim and need a human now.
 *   2. At risk second — something could not be settled.
 *   3. Merited last — the quiet, healthy majority.
 *
 * Inside one verdict group, older work is listed first. That is the direct
 * inversion of an age-based cleaner: age never moves an item up a group, but
 * among equally healthy work, the oldest is the one most worth confirming.
 */
function compareReports(left, right) {
  const order = { unmerited: 0, at_risk: 1, merited: 2 };
  const leftOrder = order[left.verdict?.key] ?? 3;
  const rightOrder = order[right.verdict?.key] ?? 3;

  if (leftOrder !== rightOrder) {
    return leftOrder - rightOrder;
  }

  return String(left.issue?.created ?? '').localeCompare(
    String(right.issue?.created ?? '')
  );
}
