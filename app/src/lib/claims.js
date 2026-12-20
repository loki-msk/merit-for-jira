/**
 * The claim engine.
 *
 * Merit's central design rule is: a language model may propose what a work item
 * assumes, but only the graph may decide whether that assumption is true. That
 * makes this file the most important one in the app. Everything here is
 * deterministic: raw graph rows in, one of three statuses out, always with a
 * reason a person can check.
 *
 * There is deliberately no I/O in this module.
 *
 *   - The same rules power the issue panel, the portfolio, and (later) the MCP
 *     tools, so a verdict cannot disagree with itself depending on the surface.
 *   - The rules can be reasoned about and tested without a Jira site.
 *   - Adding a claim type means adding one pure function, not editing UI code.
 *
 * The three statuses are intentionally not "true / false". Some questions the
 * graph simply cannot answer, and pretending otherwise is how a truth product
 * becomes untrustworthy:
 *
 *   holds        the graph contains evidence that the assumption is still true
 *   broken       the graph contains evidence that the assumption is now false
 *   unverifiable the graph cannot settle it; a human has to
 */

export const CLAIM_STATUS = Object.freeze({
  HOLDS: 'holds',
  BROKEN: 'broken',
  UNVERIFIABLE: 'unverifiable',
});

export const VERDICT = Object.freeze({
  MERITED: 'merited',
  AT_RISK: 'at_risk',
  UNMERITED: 'unmerited',
});

/**
 * Display order is also decision order: when several claims are broken, the
 * Outcome claim is the one worth saying first, because it questions whether the
 * work should exist at all rather than how it is being delivered.
 */
export const CLAIM_ORDER = Object.freeze([
  'outcome',
  'delivery',
  'dependency',
  'ownership',
]);

const CLAIM_TITLES = Object.freeze({
  outcome: 'Outcome',
  delivery: 'Delivery',
  dependency: 'Dependency',
  ownership: 'Ownership',
});

const STATUS_COPY = Object.freeze({
  holds: { label: 'Holds', tone: 'success' },
  broken: { label: 'Broken', tone: 'danger' },
  unverifiable: { label: 'Unverifiable', tone: 'warning' },
});

const VERDICT_COPY = Object.freeze({
  merited: { label: 'Merited', tone: 'success' },
  at_risk: { label: 'At risk', tone: 'warning' },
  unmerited: { label: 'Unmerited', tone: 'danger' },
});

/**
 * One claim, in the shape every surface consumes.
 *
 * `confidence` is not a second status. It answers a different question: even if
 * the status follows from the evidence, how complete was the evidence? A
 * missing goal link is unverifiable, while a goal that exists and is archived is
 * a high-confidence break. The UI can use this to avoid presenting a thin
 * finding with the same weight as a hard one.
 */
function makeClaim({
  id,
  status,
  reason,
  evidence = [],
  confidence = 'high',
  source,
  checkedAt,
}) {
  return {
    id,
    type: CLAIM_TITLES[id] ?? id,
    status,
    statusLabel: STATUS_COPY[status]?.label ?? status,
    tone: STATUS_COPY[status]?.tone ?? 'default',
    reason,
    evidence: Array.isArray(evidence) ? evidence : [],
    confidence,
    source,
    checkedAt,
  };
}

/**
 * CLAIM: Outcome — "the goal this work serves still matters."
 *
 * A goal is considered withdrawn only when it is archived. A passed due date is
 * reported as context but is NOT a break: plenty of goals run late and are
 * still the reason the work exists. Archiving is the explicit signal that
 * someone withdrew the outcome.
 *
 * If several goals are linked and at least one is active, the claim holds. The
 * work still serves something alive. Archived siblings are named in the reason
 * so a reader can judge for themselves whether the linking is tidy.
 */
export function adjudicateOutcome(signal, { now = new Date() } = {}) {
  const checkedAt = now.toISOString();
  const rows = Array.isArray(signal?.goals) ? signal.goals : [];
  const source = 'teamwork-graph:jiraWorkItemGoals';

  if (!signal?.ok) {
    // Even if a partial response carried a row or two, a read with errors is
    // not evidence a person can rely on. Say the claim could not be settled.
    return makeClaim({
      id: 'outcome',
      status: CLAIM_STATUS.UNVERIFIABLE,
      reason:
        'Goal data could not be read, so Merit cannot tell whether the outcome still matters.',
      confidence: 'low',
      source,
      checkedAt,
    });
  }

  if (rows.length === 0) {
    return makeClaim({
      id: 'outcome',
      status: CLAIM_STATUS.UNVERIFIABLE,
      reason:
        'No goal is linked to this work item. Merit cannot tell whether the outcome still matters.',
      confidence: 'low',
      source,
      checkedAt,
    });
  }

  const active = rows.filter((goal) => goal?.archived !== true);
  const archived = rows.filter((goal) => goal?.archived === true);
  const evidence = rows.map((goal) => goalEvidence(goal));

  if (active.length === 0) {
    return makeClaim({
      id: 'outcome',
      status: CLAIM_STATUS.BROKEN,
      reason: `All ${rows.length} linked goal${
        rows.length === 1 ? ' is' : 's are'
      } archived, starting with “${goalName(rows[0])}”. The work no longer serves an active outcome.`,
      evidence,
      confidence: 'high',
      source,
      checkedAt,
    });
  }

  const lead = active[0];
  let reason =
    active.length === 1
      ? `Still serves the active goal “${goalName(lead)}”.`
      : `Still serves ${active.length} active goals, including “${goalName(lead)}”.`;

  if (archived.length > 0) {
    reason += ` ${archived.length} linked goal${
      archived.length === 1 ? ' is' : 's are'
    } archived.`;
  }

  // A due date that has passed is worth surfacing, but it does not falsify the
  // claim. A goal can be late and still be the reason the work exists.
  if (lead.dueDateEndedAt && new Date(lead.dueDateEndedAt) < now) {
    reason += ` Its target date passed on ${formatDate(lead.dueDateEndedAt)}.`;
  }

  return makeClaim({
    id: 'outcome',
    status: CLAIM_STATUS.HOLDS,
    reason,
    evidence,
    confidence: 'high',
    source,
    checkedAt,
  });
}

/**
 * CLAIM: Delivery — "nobody has already shipped this."
 *
 * Only two artifact states are hard evidence of delivery:
 *
 *   - a pull request whose status is MERGED;
 *   - a deployment whose state is SUCCESSFUL.
 *
 * A successful build is not delivery. Neither is an open pull request, a
 * branch, a commit, or a deployment that is still running. Those mean work is
 * in progress, which is exactly what an open ticket is supposed to look like.
 *
 * Absence is treated as "not delivered yet", not as "unverifiable". That is a
 * deliberate asymmetry: a false hold merely leaves the team where it is today,
 * while a false break could close work that is still needed. Query failures are
 * still unverifiable, because there the evidence was never actually read.
 */
export function adjudicateDelivery(signal, { now = new Date() } = {}) {
  const checkedAt = now.toISOString();
  const artifacts = Array.isArray(signal?.artifacts) ? signal.artifacts : [];
  const source = 'teamwork-graph:jiraWorkItemDevelopmentArtifacts';

  if (!signal?.ok) {
    return makeClaim({
      id: 'delivery',
      status: CLAIM_STATUS.UNVERIFIABLE,
      reason:
        'Development artifacts could not be read, so Merit cannot tell whether this already shipped.',
      confidence: 'low',
      source,
      checkedAt,
    });
  }

  const mergedPullRequests = artifacts.filter(
    (artifact) =>
      artifact?.__typename === 'ExternalPullRequest' &&
      String(artifact.status ?? '').toUpperCase() === 'MERGED'
  );

  const successfulDeployments = artifacts.filter(
    (artifact) =>
      artifact?.__typename === 'ExternalDeployment' &&
      String(artifact.deploymentState ?? artifact.state ?? '').toUpperCase() ===
        'SUCCESSFUL'
  );

  if (mergedPullRequests.length > 0) {
    const pr = mergedPullRequests[0];
    return makeClaim({
      id: 'delivery',
      status: CLAIM_STATUS.BROKEN,
      reason: `A merged pull request already implements this${
        pr.displayId ? ` (#${pr.displayId})` : ''
      }. The ticket still reads as unfinished.`,
      evidence: mergedPullRequests.map((artifact) => ({
        label: `Merged pull request${
          artifact.displayId ? ` #${artifact.displayId}` : ''
        }${artifact.title ? ` · ${artifact.title}` : ''}`,
        url: artifact.url ?? null,
      })),
      confidence: 'high',
      source,
      checkedAt,
    });
  }

  if (successfulDeployments.length > 0) {
    const deployment = successfulDeployments[0];
    const environment = deployment.environment?.displayName;
    return makeClaim({
      id: 'delivery',
      status: CLAIM_STATUS.BROKEN,
      reason: `A successful deployment${
        deployment.displayName ? ` (“${deployment.displayName}”)` : ''
      }${environment ? ` to ${environment}` : ''} already shipped this. The ticket still reads as unfinished.`,
      evidence: successfulDeployments.map((artifact) => ({
        label: `Successful deployment${
          artifact.displayName ? ` · ${artifact.displayName}` : ''
        }${artifact.environment?.displayName ? ` · ${artifact.environment.displayName}` : ''}`,
        url: artifact.url ?? null,
      })),
      confidence: 'high',
      source,
      checkedAt,
    });
  }

  if (artifacts.length === 0) {
    return makeClaim({
      id: 'delivery',
      status: CLAIM_STATUS.HOLDS,
      reason:
        'No development artifact is linked, so nothing shows this was already delivered.',
      confidence: 'medium',
      source,
      checkedAt,
    });
  }

  return makeClaim({
    id: 'delivery',
    status: CLAIM_STATUS.HOLDS,
    reason: `No merged pull request or successful deployment is linked. ${artifacts.length} artifact${
      artifacts.length === 1 ? ' is' : 's are'
    } still in progress.`,
    evidence: artifacts.slice(0, 8).map(artifactEvidence),
    confidence: 'high',
    source,
    checkedAt,
  });
}

/**
 * CLAIM: Dependency — "the thing this waits on is still blocking."
 *
 * The graph returns the work items that block this one. Each blocker carries
 * its own live status. The claim breaks when every blocker is already done:
 * that is the classic false dependency, a ticket still waiting on work that
 * finished months ago.
 *
 * If at least one blocker is still open, the claim holds even when other
 * blockers are done. The work really is waiting on something. The stale
 * blockers are named so the link list can be tidied, but they do not falsify
 * the dependency.
 */
export function adjudicateDependency(signal, { now = new Date() } = {}) {
  const checkedAt = now.toISOString();
  const blockers = Array.isArray(signal?.blockers) ? signal.blockers : [];
  // The report passes the actual source because the dependency can fall back
  // to Jira's native links when the graph hierarchy query is unavailable.
  const source =
    signal?.source ?? 'teamwork-graph:jiraWorkItemHierarchy:BLOCKED_BY';

  if (!signal?.ok) {
    return makeClaim({
      id: 'dependency',
      status: CLAIM_STATUS.UNVERIFIABLE,
      reason:
        'Blockers could not be read, so Merit cannot tell whether this is still blocked.',
      confidence: 'low',
      source,
      checkedAt,
    });
  }

  if (blockers.length === 0) {
    return makeClaim({
      id: 'dependency',
      status: CLAIM_STATUS.HOLDS,
      reason: 'No blocker is linked to this work item.',
      confidence: 'high',
      source,
      checkedAt,
    });
  }

  const unknown = blockers.filter(isUnknownBlocker);
  const known = blockers.filter((blocker) => !isUnknownBlocker(blocker));
  const done = known.filter(isDoneBlocker);
  const open = known.filter((blocker) => !isDoneBlocker(blocker));

  // If we know nothing about any blocker's state, we must not turn "unknown"
  // into "still blocking". That would be a confident hold built on no evidence.
  if (done.length === 0 && open.length === 0) {
    return makeClaim({
      id: 'dependency',
      status: CLAIM_STATUS.UNVERIFIABLE,
      reason: `Blocker state could not be read for ${unknown.length} linked work item${
        unknown.length === 1 ? '' : 's'
      }.`,
      confidence: 'low',
      source,
      checkedAt,
    });
  }

  // Every blocker is known to be done.
  if (done.length === blockers.length) {
    return makeClaim({
      id: 'dependency',
      status: CLAIM_STATUS.BROKEN,
      reason: `Blocked by ${blockerList(done)}, ${
        done.length === 1 ? 'which is' : 'which are'
      } already done. Nothing is actually holding this work back.`,
      evidence: blockers.map(blockerEvidence),
      confidence: 'high',
      source,
      checkedAt,
    });
  }

  // Nothing is known to still be open, but some blockers could not be read
  // (done plus unknown, or all unknown). Neither a hold nor a break is honest.
  if (open.length === 0) {
    return makeClaim({
      id: 'dependency',
      status: CLAIM_STATUS.UNVERIFIABLE,
      reason: `Blocker state could not be read for ${unknown.length} linked work item${
        unknown.length === 1 ? '' : 's'
      }; ${done.length} other blocker${
        done.length === 1 ? ' is' : 's are'
      } already done.`,
      confidence: 'low',
      source,
      checkedAt,
    });
  }

  // At least one blocker is confirmed open, so the dependency is real.
  let reason = `Still blocked by ${blockerList(open)}.`;
  if (done.length > 0) {
    reason += ` ${done.length} other blocker${
      done.length === 1 ? ' is' : 's are'
    } already done and could be unlinked.`;
  }
  if (unknown.length > 0) {
    reason += ` Blocker state could not be read for ${unknown.length} other linked work item${
      unknown.length === 1 ? '' : 's'
    }.`;
  }

  return makeClaim({
    id: 'dependency',
    status: CLAIM_STATUS.HOLDS,
    reason,
    evidence: blockers.map(blockerEvidence),
    confidence: unknown.length > 0 ? 'medium' : 'high',
    source,
    checkedAt,
  });
}

/**
 * CLAIM: Ownership — "the person responsible still owns this area."
 *
 * Merit tries the strongest available ownership fact first:
 *
 *   1. the assignee is the owner of a goal this work serves (strongest, because
 *      it ties accountability for the outcome to the work);
 *   2. the assignee shares a team with the Jira space the work lives in;
 *   3. otherwise the graph cannot judge area ownership.
 *
 * An unassigned ticket is unverifiable, not broken. There is no owner to be
 * wrong, and the right action is "assign someone", not "close the work". A
 * deactivated account is broken: the ticket names an owner who cannot act.
 */
export function adjudicateOwnership(signal, { now = new Date() } = {}) {
  const checkedAt = now.toISOString();
  const source = 'teamwork-graph:atlassianUserInTeams+atlassianTeamsBySpace';
  const assignee = signal?.assignee ?? null;

  if (!assignee) {
    return makeClaim({
      id: 'ownership',
      status: CLAIM_STATUS.UNVERIFIABLE,
      reason:
        'No assignee is set, so Merit cannot check whether the owner still owns this area.',
      confidence: 'low',
      source,
      checkedAt,
    });
  }

  // The claim copy deliberately talks about "the assignee" instead of printing
  // a display name: the evidence that matters is the relationship (account
  // active, owns the goal, shares a team), not the person's identity.

  if (assignee.active === false) {
    return makeClaim({
      id: 'ownership',
      status: CLAIM_STATUS.BROKEN,
      reason:
        "The assignee's Atlassian account is deactivated. The work has an owner who cannot act on it.",
      confidence: 'high',
      source,
      checkedAt,
    });
  }

  const ownedGoals = (signal?.goals ?? []).filter((goal) =>
    ownerMatchesAssignee(goal?.owner, assignee)
  );

  if (ownedGoals.length > 0) {
    return makeClaim({
      id: 'ownership',
      status: CLAIM_STATUS.HOLDS,
      reason: `The assignee also owns the goal this work serves (“${goalName(
        ownedGoals[0]
      )}”), so accountability for the outcome and the work sit together.`,
      evidence: ownedGoals.map((goal) => goalEvidence(goal)),
      confidence: 'high',
      source,
      checkedAt,
    });
  }

  if (signal?.teamDataOk && signal?.spaceTeams?.length > 0) {
    const shared = signal.sharedTeams ?? [];

    if (shared.length > 0) {
      return makeClaim({
        id: 'ownership',
        status: CLAIM_STATUS.HOLDS,
        reason: `The assignee belongs to ${teamList(
          shared
        )}, a team linked to this Jira space.`,
        evidence: shared.map((team) => teamEvidence(team)),
        confidence: 'high',
        source,
        checkedAt,
      });
    }

    return makeClaim({
      id: 'ownership',
      status: CLAIM_STATUS.BROKEN,
      reason: `The assignee belongs to none of the ${
        signal.spaceTeams.length
      } team${
        signal.spaceTeams.length === 1 ? '' : 's'
      } linked to this Jira space. The work has an owner outside the area.`,
      evidence: signal.spaceTeams.map((team) => teamEvidence(team)),
      confidence: 'high',
      source,
      checkedAt,
    });
  }

  return makeClaim({
    id: 'ownership',
    status: CLAIM_STATUS.UNVERIFIABLE,
    reason:
      'No team is linked to this Jira space, and the assignee is not the goal owner, so area ownership could not be checked.',
    confidence: 'low',
    source,
    checkedAt,
  });
}

/**
 * Turns a set of claims into the one thing a person actually needs: should this
 * work continue, stop, or be looked at by a human?
 *
 *   Unmerited  at least one claim is broken
 *   At risk    nothing is broken, but at least one claim cannot be settled
 *   Merited    every load-bearing claim holds
 *
 * The broken claim is named first because "why" matters more than "how many".
 */
export function computeVerdict(claims, { now = new Date() } = {}) {
  const ordered = orderClaims(claims);
  const broken = ordered.filter(
    (claim) => claim.status === CLAIM_STATUS.BROKEN
  );
  const unverifiable = ordered.filter(
    (claim) => claim.status === CLAIM_STATUS.UNVERIFIABLE
  );

  let key = VERDICT.MERITED;
  if (broken.length > 0) {
    key = VERDICT.UNMERITED;
  } else if (unverifiable.length > 0) {
    key = VERDICT.AT_RISK;
  }

  const copy = VERDICT_COPY[key];

  let summary;
  if (key === VERDICT.UNMERITED) {
    const lead = broken[0];
    summary = `${lead.type} is broken. ${lead.reason}`;
    if (broken.length > 1) {
      summary += ` ${broken.length - 1} other claim${
        broken.length === 2 ? ' is' : 's are'
      } also broken.`;
    }
  } else if (key === VERDICT.AT_RISK) {
    const lead = unverifiable[0];
    summary = `${lead.type} cannot be settled by the graph. ${lead.reason}`;
    if (unverifiable.length > 1) {
      summary += ` ${unverifiable.length - 1} other claim${
        unverifiable.length === 2 ? ' is' : 's are'
      } also unverifiable.`;
    }
  } else {
    summary = `All ${ordered.length} load-bearing claims still hold.`;
  }

  return {
    key,
    label: copy.label,
    tone: copy.tone,
    summary,
    brokenClaimIds: broken.map((claim) => claim.id),
    unverifiableClaimIds: unverifiable.map((claim) => claim.id),
    counts: {
      total: ordered.length,
      holds: ordered.filter((claim) => claim.status === CLAIM_STATUS.HOLDS)
        .length,
      broken: broken.length,
      unverifiable: unverifiable.length,
    },
    decidedAt: now.toISOString(),
  };
}

/**
 * Sorts claims into decision order and tolerates an incomplete array, which is
 * useful while a surface shows a partial report.
 */
export function orderClaims(claims) {
  const list = Array.isArray(claims) ? claims.filter(Boolean) : [];
  return [...list].sort((left, right) => {
    const leftIndex = CLAIM_ORDER.indexOf(left.id);
    const rightIndex = CLAIM_ORDER.indexOf(right.id);
    return (leftIndex === -1 ? 99 : leftIndex) -
      (rightIndex === -1 ? 99 : rightIndex);
  });
}

/** A blocker whose state was not returned cannot be treated as open or done. */
function isUnknownBlocker(blocker) {
  return (
    !blocker?.statusCategoryKey &&
    !blocker?.statusCategory &&
    !blocker?.statusName &&
    !blocker?.resolvedAt
  );
}

/** A blocker no longer blocks when it is in a done status or has a resolution. */
function isDoneBlocker(blocker) {
  const category = String(
    blocker?.statusCategoryKey ?? blocker?.statusCategory ?? ''
  ).toLowerCase();
  if (category === 'done') {
    return true;
  }
  return Boolean(blocker?.resolvedAt);
}

/**
 * Matches a goal owner to the issue assignee.
 *
 * The graph exposes a user's global id and, on the AtlassianUser fragment, an
 * account id. Jira's assignee object exposes an account id. A global id can
 * contain the account id as its final path segment, so we accept both an exact
 * match and a suffix match. We never match on display name: two people can
 * share a name.
 */
function ownerMatchesAssignee(owner, assignee) {
  const accountId =
    assignee?.accountId == null ? null : String(assignee.accountId);
  if (!owner || !accountId) {
    return false;
  }

  const ownerAccountId =
    owner.accountId == null ? null : String(owner.accountId);
  if (ownerAccountId && ownerAccountId === accountId) {
    return true;
  }

  if (owner.id == null) {
    return false;
  }

  const ownerId = String(owner.id);
  return (
    ownerId === accountId ||
    ownerId.endsWith(`/${accountId}`) ||
    ownerId.endsWith(`:${accountId}`)
  );
}

function goalEvidence(goal) {
  return {
    label: `${goal?.name ?? goal?.key ?? 'Unnamed goal'}${
      goal?.archived === true ? ' · archived' : ''
    }`,
    url: goal?.url ?? null,
  };
}

function teamEvidence(team) {
  return {
    label: team?.displayName ?? 'Unnamed team',
    url: team?.profileUrl ?? null,
  };
}

function blockerEvidence(blocker) {
  return {
    label: `${blocker?.key ?? 'Unknown work item'}${
      blocker?.summary ? ` · ${blocker.summary}` : ''
    }${blocker?.statusName ? ` · ${blocker.statusName}` : ''}`,
    url: blocker?.webUrl ?? null,
  };
}

function artifactEvidence(artifact) {
  const type = artifact?.__typename ?? 'Artifact';
  const label =
    artifact?.displayName ??
    artifact?.title ??
    artifact?.displayId ??
    artifact?.message ??
    type;

  return {
    label: `${humanType(type)} · ${label}${
      artifact?.status ? ` · ${artifact.status}` : ''
    }${artifact?.deploymentState ? ` · ${artifact.deploymentState}` : ''}`,
    url: artifact?.url ?? null,
  };
}

function humanType(typename) {
  return String(typename)
    .replace(/^External/, '')
    .replace(/([a-z])([A-Z])/g, '$1 $2');
}

function goalName(goal) {
  return goal?.name ?? goal?.key ?? goal?.id ?? 'Unnamed goal';
}

function blockerList(blockers) {
  return blockers
    .map(
      (blocker) =>
        `${blocker?.key ?? 'unknown'}${
          blocker?.statusName ? ` (${blocker.statusName})` : ''
        }`
    )
    .join(', ');
}

function teamList(teams) {
  const names = teams.map((team) => `“${team?.displayName ?? 'Unnamed team'}”`);
  if (names.length === 1) {
    return names[0];
  }
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

function formatDate(value) {
  try {
    return new Date(value).toLocaleDateString('en-GB', {
      day: 'numeric',
      month: 'short',
      year: 'numeric',
    });
  } catch {
    return String(value);
  }
}
