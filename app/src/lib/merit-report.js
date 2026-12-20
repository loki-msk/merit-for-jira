import api, { route } from '@forge/api';
import {
  buildJiraIssueAri,
  buildJiraProjectAri,
  fetchDependenciesForIssue,
  fetchDevelopmentArtifactsForIssue,
  fetchGoalsForIssue,
  fetchOwnershipSignals,
} from './signals';
import {
  adjudicateDependency,
  adjudicateDelivery,
  adjudicateOutcome,
  adjudicateOwnership,
  computeVerdict,
  orderClaims,
} from './claims';

/**
 * Builds the Merit Report for one work item, and records the human decision
 * that follows it.
 *
 * This is the only module that combines the four data sources. The split is
 * deliberate:
 *
 *   signals.js        talks to Teamwork Graph and returns raw rows
 *   claims.js         turns raw rows into verdicts, with no I/O
 *   merit-report.js   resolves the work item, calls both, and persists decisions
 *
 * Keeping the orchestration in one place means the issue panel, the portfolio
 * page and any future MCP tool all produce exactly the same report.
 */

/**
 * Property key used for the Merit Record on the Jira issue itself.
 *
 * Storing the record on the issue has three advantages over an external store:
 *   - the decision travels with the work item, including through project moves;
 *   - it is readable by anyone who can see the issue, not just the app;
 *   - there is no second database to secure, back up, or explain to a judge.
 *
 * The audit comment is still written because a property is not visible to most
 * people. The property is the machine-readable record; the comment is the human
 * one.
 */
export const MERIT_PROPERTY_KEY = 'merit.record';

const ISSUE_FIELDS = [
  'summary',
  'project',
  'issuetype',
  'status',
  'created',
  'resolution',
  'assignee',
  'issuelinks',
  'parent',
].join(',');

const DECISIONS = Object.freeze({
  keep: 'Still needed',
  reconfirm: 'Re-confirmed',
  rescope: 'Re-scope',
  close: 'Close as unmerited',
});

/**
 * Resolves the work item, reads all four claim sources, adjudicates, and
 * attaches any recorded decision.
 *
 * `issueKey` is the normal path. `issueId` exists because the issue panel
 * context carries both and a caller may have only the numeric id.
 */
export async function collectMeritReport({
  cloudId,
  issueKey,
  issueId,
} = {}) {
  const report = {
    ok: false,
    generatedAt: new Date().toISOString(),
    cloudId: cloudId ?? null,
    issue: null,
    claims: [],
    verdict: null,
    record: null,
    evidence: null,
    problems: [],
  };

  if (!cloudId) {
    report.problems.push('No cloudId in the invocation context.');
    return report;
  }

  const resolved = await resolveIssue({ issueKey, issueId });
  if (!resolved.ok) {
    report.problems.push(resolved.error);
    return report;
  }

  const issue = resolved.issue;
  const issueAri = buildJiraIssueAri(cloudId, issue.id);
  const projectAri = issue.projectId
    ? buildJiraProjectAri(cloudId, issue.projectId)
    : null;
  const userAri = issue.assignee?.accountId
    ? `ari:cloud:identity::user/${issue.assignee.accountId}`
    : null;

  // The four sources are independent, so they run together. allSettled is
  // important: one failed query should weaken one claim, not blank the report.
  const [goalsResult, deliveryResult, dependencyResult, ownershipResult] =
    await Promise.allSettled([
      fetchGoalsForIssue(issueAri),
      fetchDevelopmentArtifactsForIssue(issueAri),
      fetchDependenciesForIssue(issueAri, ['BLOCKED_BY']),
      fetchOwnershipSignals({ userAri, spaceAri: projectAri }),
    ]);

  const goals = normalizeGoals(goalsResult, report.problems);
  const delivery = normalizeDelivery(deliveryResult, report.problems);
  const dependency = normalizeDependency(
    dependencyResult,
    report.problems,
    resolved.blockers
  );
  const ownership = normalizeOwnership(
    ownershipResult,
    report.problems,
    issue.assignee
  );

  const claims = orderClaims([
    adjudicateOutcome(goals),
    adjudicateDelivery(delivery),
    adjudicateDependency(dependency),
    adjudicateOwnership({
      ...ownership,
      assignee: issue.assignee,
      goals: goals.goals,
    }),
  ]);

  const verdict = computeVerdict(claims);
  const recordResult = await readMeritRecord(issue.key);
  if (!recordResult.ok) {
    // A missing record is normal; an unreadable one is worth surfacing but must
    // not prevent the report itself from rendering.
    report.problems.push(
      `Merit record could not be read: ${recordResult.error}`
    );
  }

  report.ok = true;
  report.issue = {
    ...issue,
    issueAri,
    ageDays: daysSince(issue.created),
  };
  report.claims = claims;
  report.verdict = verdict;
  report.record = recordResult.value ?? null;
  report.evidence = {
    goals: goals.goals.length,
    archivedGoals: goals.goals.filter((goal) => goal?.archived === true).length,
    artifacts: delivery.artifacts.length,
    shippedArtifacts: delivery.artifacts.filter(isShippedArtifact).length,
    blockers: dependency.blockers.length,
    doneBlockers: dependency.blockers.filter(isDoneBlocker).length,
    assignee: issue.assignee?.displayName ?? null,
    ownershipAdjudicable: ownership.teamDataOk === true,
  };
  report.decision = recordResult.value ?? null;

  return report;
}

/**
 * Reads one work item over REST.
 *
 * Assignee `active` matters: a deactivated account keeps the display name on
 * the issue, so the field alone looks like ownership is intact. The active flag
 * is the difference between "has an owner" and "names someone who cannot act".
 */
async function resolveIssue({ issueKey, issueId }) {
  const identifier = issueKey || issueId;
  if (!identifier) {
    return {
      ok: false,
      error: 'No work item key or id was supplied.',
    };
  }

  try {
    const response = await api
      .asUser()
      .requestJira(
        route`/rest/api/3/issue/${identifier}?fields=${ISSUE_FIELDS}`
      );

    if (!response.ok) {
      const text = await response.text();
      return {
        ok: false,
        error: `Jira could not read ${identifier}: HTTP ${
          response.status
        } ${text.slice(0, 200)}`,
      };
    }

    const issue = await response.json();
    const fields = issue.fields ?? {};
    const projectSelf = fields.project?.self ?? null;
    let baseUrl = null;
    if (projectSelf) {
      try {
        baseUrl = new URL(projectSelf).origin;
      } catch {
        // A malformed project URL should cost us an "Open in Jira" link, not
        // the whole report. The key is still enough to find the issue.
        baseUrl = null;
      }
    }

    return {
      ok: true,
      // Blockers read straight from Jira's issue links. They are the fallback
      // for the dependency claim when Teamwork Graph's hierarchy query is
      // unavailable, and cost nothing extra: they arrive with the issue.
      blockers: extractRestBlockers(fields.issuelinks, baseUrl),
      issue: {
        id: issue.id,
        key: issue.key,
        summary: fields.summary ?? null,
        status: fields.status?.name ?? null,
        statusCategory: fields.status?.statusCategory?.key ?? null,
        issueType: fields.issuetype?.name ?? null,
        created: fields.created ?? null,
        resolution: fields.resolution?.name ?? null,
        projectId: fields.project?.id ?? null,
        projectKey: fields.project?.key ?? null,
        projectName: fields.project?.name ?? null,
        parent: fields.parent
          ? {
              key: fields.parent.key ?? null,
              summary: fields.parent.fields?.summary ?? null,
            }
          : null,
        assignee: fields.assignee
          ? {
              accountId: fields.assignee.accountId ?? null,
              displayName:
                fields.assignee.displayName ??
                fields.assignee.emailAddress ??
                'Unnamed assignee',
              active: fields.assignee.active,
              accountType: fields.assignee.accountType ?? null,
            }
          : null,
        url: baseUrl ? `${baseUrl}/browse/${issue.key}` : null,
      },
    };
  } catch (error) {
    return {
      ok: false,
      error: `Jira lookup threw for ${identifier}: ${error.message}`,
    };
  }
}

/**
 * Normalizes goals into the shape claims.js expects.
 *
 * A rejected promise and an empty successful result are different findings, so
 * they carry different `ok` flags into the claim engine.
 */
function normalizeGoals(result, problems) {
  if (result.status !== 'fulfilled') {
    problems.push(`Goal query rejected: ${result.reason?.message ?? 'unknown'}`);
    return { ok: false, goals: [] };
  }

  const value = result.value ?? {};
  if (!value.ok) {
    problems.push(
      `Goal query failed: ${
        value.errors?.[0]?.message ?? `HTTP ${value.status}`
      }`
    );
  }

  return {
    ok: value.ok === true,
    goals: filterGoalRows(value.goals),
  };
}

/**
 * The goal query also returns archived and unrelated goal types. Merit keeps the
 * real AtlassianGoal rows and drops anything that cannot be named, because an
 * unnamed row cannot support a citation.
 */
function filterGoalRows(rows) {
  if (!Array.isArray(rows)) {
    return [];
  }
  return rows.filter(
    (row) =>
      row &&
      (row.__typename === 'AtlassianGoal' || row.name || row.key || row.id)
  );
}

function normalizeDelivery(result, problems) {
  if (result.status !== 'fulfilled') {
    problems.push(
      `Development artifact query rejected: ${
        result.reason?.message ?? 'unknown'
      }`
    );
    return { ok: false, artifacts: [] };
  }

  const value = result.value ?? {};
  if (!value.ok) {
    problems.push(
      `Development artifact query failed: ${
        value.errors?.[0]?.message ?? `HTTP ${value.status}`
      }`
    );
  }

  return {
    ok: value.ok === true,
    artifacts: Array.isArray(value.artifacts) ? value.artifacts : [],
  };
}

/**
 * Normalizes blockers. Teamwork Graph returns a JiraWorkItem union member; the
 * claim only needs the fields that let a reader check the status themselves.
 *
 * The graph is tried first. When the hierarchy query fails (the Teamwork Graph
 * API is in Preview and the hierarchy path currently answers some sites with
 * `OperationNotSupported`), Merit falls back to the blocker links that arrived
 * with the Jira issue itself. A fallback is named in the report notes and in
 * the claim's source so a reader always knows which system answered.
 */
function normalizeDependency(result, problems, restBlockers) {
  const value = result.status === 'fulfilled' ? result.value ?? {} : {};
  const graphOk = result.status === 'fulfilled' && value.ok === true;

  if (graphOk) {
    const blockers = (Array.isArray(value.items) ? value.items : []).map(
      (item) => ({
        key: item?.key ?? null,
        summary: item?.summary ?? null,
        statusName: item?.status?.name ?? null,
        statusCategoryKey: item?.status?.statusCategory?.key ?? null,
        resolvedAt: item?.resolvedAt ?? null,
        webUrl: item?.webUrl ?? null,
      })
    );

    return {
      ok: true,
      blockers,
      source: 'teamwork-graph:jiraWorkItemHierarchy:BLOCKED_BY',
    };
  }

  const graphError =
    result.status !== 'fulfilled'
      ? result.reason?.message ?? 'unknown error'
      : value.errors?.[0]?.message ?? `HTTP ${value.status}`;

  if (Array.isArray(restBlockers)) {
    problems.push(
      `Dependency checked from Jira issue links because the Teamwork Graph hierarchy query is unavailable on this site (${graphError}).`
    );
    return {
      ok: true,
      blockers: restBlockers,
      source: 'jira-rest:issuelinks',
    };
  }

  problems.push(`Blocker query failed: ${graphError}`);
  return {
    ok: false,
    blockers: [],
    source: 'teamwork-graph:jiraWorkItemHierarchy:BLOCKED_BY',
  };
}

/**
 * Reads "this issue is blocked by" links from a Jira issue payload.
 *
 * On the blocked issue, Jira's REST representation puts the blocking issue in
 * `inwardIssue` (the type's inward label is "is blocked by"). This matches
 * what the Jira UI shows and is the opposite of what the field names suggest,
 * so the direction was checked against the UI before being encoded here.
 *
 * Only inward "Blocks" links count as blockers. "Relates to", duplicates, and
 * outward "blocks" links are different relationships and must not affect the
 * Dependency claim.
 */
function extractRestBlockers(issuelinks, baseUrl) {
  if (!Array.isArray(issuelinks)) {
    return [];
  }

  const blockers = [];

  for (const link of issuelinks) {
    const blocker = link?.inwardIssue;
    if (!blocker?.key) {
      continue;
    }

    const inwardLabel = String(link?.type?.inward ?? '').toLowerCase();
    const typeName = String(link?.type?.name ?? '').toLowerCase();
    const isBlockedBy =
      inwardLabel.includes('blocked by') || typeName === 'blocks';
    if (!isBlockedBy) {
      continue;
    }

    const fields = blocker.fields ?? {};
    blockers.push({
      key: blocker.key,
      summary: fields.summary ?? null,
      statusName: fields.status?.name ?? null,
      statusCategoryKey: fields.status?.statusCategory?.key ?? null,
      resolvedAt: fields.resolutiondate ?? null,
      webUrl: baseUrl ? `${baseUrl}/browse/${blocker.key}` : null,
    });
  }

  return blockers;
}

/**
 * Normalizes ownership. `teamDataOk` is true only when the graph confirmed that
 * the space has linked teams to compare against. An empty team list is not
 * evidence that the owner is wrong.
 */
function normalizeOwnership(result, problems, assignee) {
  if (result.status !== 'fulfilled') {
    problems.push(
      `Ownership query rejected: ${result.reason?.message ?? 'unknown'}`
    );
    return {
      teamDataOk: false,
      userTeams: [],
      spaceTeams: [],
      sharedTeams: [],
      assignee,
    };
  }

  const value = result.value ?? {};
  const userTeams = value.userTeams?.rows ?? [];
  const spaceTeams = value.spaceTeams?.rows ?? [];
  const sharedIds = new Set(value.sharedTeamIds ?? []);
  const sharedTeams = userTeams.filter((team) => sharedIds.has(team?.id));

  if (!value.userTeams?.ok || !value.spaceTeams?.ok) {
    const message =
      value.userTeams?.errors?.[0]?.message ??
      value.spaceTeams?.errors?.[0]?.message ??
      'one of the team queries did not succeed';
    problems.push(`Ownership query incomplete: ${message}`);
  }

  return {
    teamDataOk:
      value.adjudicable === true &&
      value.userTeams?.ok === true &&
      value.spaceTeams?.ok === true,
    userTeams,
    spaceTeams,
    sharedTeams,
    assignee,
  };
}

function isShippedArtifact(artifact) {
  const type = artifact?.__typename;
  if (type === 'ExternalPullRequest') {
    return String(artifact.status ?? '').toUpperCase() === 'MERGED';
  }
  if (type === 'ExternalDeployment') {
    return (
      String(artifact.deploymentState ?? artifact.state ?? '').toUpperCase() ===
      'SUCCESSFUL'
    );
  }
  return false;
}

function isDoneBlocker(blocker) {
  return (
    String(
      blocker?.statusCategoryKey ?? blocker?.statusCategory ?? ''
    ).toLowerCase() === 'done' || Boolean(blocker?.resolvedAt)
  );
}

function daysSince(value) {
  if (!value) {
    return null;
  }
  const then = new Date(value).getTime();
  if (!Number.isFinite(then)) {
    return null;
  }
  return Math.max(0, Math.floor((Date.now() - then) / 86400000));
}

/**
 * Reads the Merit Record stored on the issue.
 *
 * Jira returns 404 when the property has never been set, which is the normal
 * state for an issue that has not been reviewed. That is not an error.
 */
export async function readMeritRecord(issueKey) {
  try {
    const response = await api
      .asUser()
      .requestJira(
        route`/rest/api/3/issue/${issueKey}/properties/${MERIT_PROPERTY_KEY}`
      );

    if (response.status === 404) {
      return { ok: true, value: null };
    }

    if (!response.ok) {
      const text = await response.text();
      return {
        ok: false,
        error: `HTTP ${response.status} ${text.slice(0, 200)}`,
      };
    }

    const body = await response.json();
    return { ok: true, value: body?.value ?? null };
  } catch (error) {
    return { ok: false, error: error.message };
  }
}

/**
 * Records a human decision.
 *
 * The order is deliberate:
 *   1. rebuild the report, so the record cites the evidence at decision time;
 *   2. write the property (the durable record);
 *   3. write the audit comment (the human-visible citation);
 *   4. only for "close", attempt a transition to a done status.
 *
 * A failed transition does not roll back the decision. The human asked to close
 * the work; Merit records that intent and reports that the workflow prevented
 * the status change. Silently discarding the decision would be worse.
 */
export async function applyMeritDecision({
  cloudId,
  issueKey,
  issueId,
  decision,
  note,
  accountId,
} = {}) {
  if (!DECISIONS[decision]) {
    return {
      ok: false,
      error: `Unknown decision “${decision}”. Expected one of: ${Object.keys(
        DECISIONS
      ).join(', ')}.`,
    };
  }

  const report = await collectMeritReport({ cloudId, issueKey, issueId });
  if (!report.ok) {
    return {
      ok: false,
      error: report.problems[0] ?? 'Could not build a Merit Report.',
      problems: report.problems,
    };
  }

  const decidedAt = new Date().toISOString();
  const cleanNote =
    typeof note === 'string' ? note.trim().slice(0, 2000) || null : null;
  const record = {
    version: 1,
    issueKey: report.issue.key,
    decidedAt,
    decidedBy: accountId ?? null,
    decision,
    decisionLabel: DECISIONS[decision],
    note: cleanNote,
    verdict: {
      key: report.verdict.key,
      label: report.verdict.label,
      summary: report.verdict.summary,
    },
    claims: report.claims.map((claim) => ({
      id: claim.id,
      type: claim.type,
      status: claim.status,
      statusLabel: claim.statusLabel,
      reason: claim.reason,
    })),
    evidence: collectEvidence(report.claims),
  };

  const property = await writeMeritRecord(report.issue.key, record);
  if (!property.ok) {
    return {
      ok: false,
      error: `Could not record the decision: ${property.error}`,
      record,
    };
  }

  const comment = await writeAuditComment({
    issueKey: report.issue.key,
    decision,
    decisionLabel: DECISIONS[decision],
    note: record.note,
    verdict: report.verdict,
    claims: report.claims,
  });

  const transition =
    decision === 'close'
      ? await attemptDoneTransition(report.issue.key)
      : { attempted: false, ok: false, status: null, error: null };

  return {
    ok: true,
    record,
    comment,
    transition,
  };
}

/**
 * Flattens evidence into the small, linkable set stored on the issue. The
 * property value is capped at 32 KB by Jira, so it is intentionally not the
 * whole graph response.
 */
function collectEvidence(claims) {
  const seen = new Set();
  const evidence = [];

  for (const claim of claims) {
    for (const item of claim.evidence ?? []) {
      if (!isHttpUrl(item?.url) || seen.has(item.url)) {
        continue;
      }
      seen.add(item.url);
      evidence.push({
        claim: claim.type,
        label: item.label ?? item.url,
        url: item.url,
      });
    }
  }

  return evidence.slice(0, 24);
}

function isHttpUrl(value) {
  return typeof value === 'string' && /^https?:\/\//i.test(value);
}

async function writeMeritRecord(issueKey, record) {
  try {
    const response = await api
      .asUser()
      .requestJira(
        route`/rest/api/3/issue/${issueKey}/properties/${MERIT_PROPERTY_KEY}`,
        {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(record),
        }
      );

    if (!response.ok) {
      const text = await response.text();
      return {
        ok: false,
        error: `HTTP ${response.status} ${text.slice(0, 300)}`,
      };
    }

    return { ok: true };
  } catch (error) {
    return { ok: false, error: error.message };
  }
}

/**
 * Writes the decision as a Jira comment in Atlassian Document Format.
 *
 * The comment is the citation surface. It repeats every claim status and adds
 * links to the underlying evidence, so a reader does not have to trust the app
 * to see why the verdict was reached.
 */
async function writeAuditComment({
  issueKey,
  decision,
  decisionLabel,
  note,
  verdict,
  claims,
}) {
  const content = [
    paragraph([
      strong('Merit decision: '),
      strong(decisionLabel),
      text(` (${decision}).`),
    ]),
    paragraph([
      text('Verdict at decision time: '),
      strong(verdict.label),
      text(`. ${verdict.summary}`),
    ]),
  ];

  if (note) {
    content.push(paragraph([text(note)]));
  }

  content.push(
    bulletList(
      claims.map((claim) =>
        listItem([
          paragraph([
            strong(`${claim.type}: ${claim.statusLabel}. `),
            text(claim.reason),
          ]),
        ])
      )
    )
  );

  const sources = collectEvidence(claims);
  if (sources.length > 0) {
    content.push(paragraph([strong('Evidence')]));
    content.push(
      bulletList(
        sources.map((source) =>
          listItem([
            paragraph([
              text(`${source.claim}: ${source.label} · `),
              link(source.url, source.url),
            ]),
          ])
        )
      )
    );
  }

  content.push(
    paragraph([
      text(
        'Recorded by Merit. The full machine-readable record is stored on this issue as the '
      ),
      code(MERIT_PROPERTY_KEY),
      text(' property.')
    ])
  );

  const body = { type: 'doc', version: 1, content };

  try {
    const response = await api
      .asUser()
      .requestJira(route`/rest/api/3/issue/${issueKey}/comment`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ body }),
      });

    if (!response.ok) {
      const text = await response.text();
      return {
        ok: false,
        status: response.status,
        error: text.slice(0, 300),
      };
    }

    const comment = await response.json();
    return { ok: true, status: response.status, id: comment.id ?? null };
  } catch (error) {
    return { ok: false, status: null, error: error.message };
  }
}

/**
 * Attempts to move the issue to a done status.
 *
 * Workflows differ per project, so Merit asks Jira which transitions are
 * available instead of hardcoding an id. If no done transition exists, the
 * decision is still recorded and the result says so.
 */
async function attemptDoneTransition(issueKey) {
  try {
    const response = await api
      .asUser()
      .requestJira(route`/rest/api/3/issue/${issueKey}/transitions`);

    if (!response.ok) {
      const text = await response.text();
      return {
        attempted: true,
        ok: false,
        status: response.status,
        error: `Could not read transitions: ${text.slice(0, 200)}`,
      };
    }

    const body = await response.json();
    const transitions = Array.isArray(body.transitions) ? body.transitions : [];
    const done = transitions.find(
      (transition) =>
        String(transition?.to?.statusCategory?.key).toLowerCase() === 'done'
    );

    if (!done) {
      return {
        attempted: true,
        ok: false,
        status: null,
        error: 'No transition to a done status is available in this workflow.',
      };
    }

    const post = await api
      .asUser()
      .requestJira(route`/rest/api/3/issue/${issueKey}/transitions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        // The audit comment was already posted by writeAuditComment. Keeping
        // the transition body to the bare minimum avoids depending on field
        // update syntax, which differs across workflow configurations.
        body: JSON.stringify({ transition: { id: done.id } }),
      });

    if (!post.ok) {
      const text = await post.text();
      return {
        attempted: true,
        ok: false,
        status: post.status,
        error: text.slice(0, 300),
      };
    }

    return {
      attempted: true,
      ok: true,
      status: post.status,
      transitionId: done.id,
      to: done.name ?? null,
      error: null,
    };
  } catch (error) {
    return {
      attempted: true,
      ok: false,
      status: null,
      error: error.message,
    };
  }
}

/* ------------------------------------------------------------------ */
/* Small Atlassian Document Format helpers                             */
/* ------------------------------------------------------------------ */

function paragraph(content) {
  return { type: 'paragraph', content };
}

function text(value, marks) {
  return marks ? { type: 'text', text: String(value), marks } : { type: 'text', text: String(value) };
}

function strong(value) {
  return text(value, [{ type: 'strong' }]);
}

function code(value) {
  return text(value, [{ type: 'code' }]);
}

function link(href, label) {
  return text(label, [{ type: 'link', attrs: { href } }]);
}

function bulletList(items) {
  return { type: 'bulletList', content: items };
}

function listItem(content) {
  return { type: 'listItem', content };
}
