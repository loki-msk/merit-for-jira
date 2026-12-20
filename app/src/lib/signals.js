import { runTeamworkGraphQuery } from './teamwork-graph';

/**
 * A Jira work item is identified in Teamwork Graph by an ARI, not by its key.
 * Format (from the ARIs documentation):
 *   ari:cloud:jira:{cloudId}:issue/{numericIssueId}
 */
export function buildJiraIssueAri(cloudId, issueId) {
  return `ari:cloud:jira:${cloudId}:issue/${issueId}`;
}

/**
 * A Jira project (now called a Jira space in the graph) uses the `project`
 * object type, not `issue`.
 *   ari:cloud:jira:{cloudId}:project/{projectId}
 */
export function buildJiraProjectAri(cloudId, projectId) {
  return `ari:cloud:jira:${cloudId}:project/${projectId}`;
}

/**
 * CLAIM: Outcome — "this work still serves a goal we care about."
 *
 * `jiraWorkItemGoals` is a curated query, so it needs no registration and no
 * Cypher. It returns every Atlassian goal linked to the work item.
 *
 * A goal is considered withdrawn when it is archived. A passed due date is
 * reported as context, never as a break. We return the raw goal fields and let
 * the claim engine decide, so the verdict logic stays in one place.
 */
export async function fetchGoalsForIssue(issueAri) {
  const query = `
    query merit_goals($id: ID!) {
      jiraWorkItemGoals(id: $id, first: 25) {
        edges {
          node {
            __typename
            ... on AtlassianGoal {
              id
              key
              name
              archived
              createdAt
              updatedAt
              dueDateStartedAt
              dueDateEndedAt
              url
              # Ownership uses the goal owner as its strongest signal: if the
              # person doing the work also owns the outcome, accountability is
              # coherent. accountId is on the concrete AtlassianUser type, not
              # on the User interface, so it needs a fragment.
              owner {
                __typename
                id
                name
                ... on AtlassianUser {
                  accountId
                }
              }
            }
          }
        }
        pageInfo {
          hasNextPage
          endCursor
        }
      }
    }
  `;

  const result = await runTeamworkGraphQuery(query, { id: issueAri });
  return {
    source: 'teamwork-graph:jiraWorkItemGoals',
    ...result,
    goals: extractNodes(result, 'jiraWorkItemGoals'),
  };
}

/**
 * CLAIM: Delivery — "nobody has built this yet."
 *
 * `jiraWorkItemDevelopmentArtifacts` returns every development artifact linked
 * to the work item: pull requests, commits, branches, builds, deployments,
 * designs, and the repositories that contain them. A MERGED pull request or a
 * SUCCESSFUL deployment is hard evidence that the work already shipped
 * somewhere, even if nobody updated the Jira status.
 *
 * This is deliberately broader than pull requests. A team using Bitbucket
 * Pipelines may have a deployment but never link a PR to the work item.
 */
export async function fetchDevelopmentArtifactsForIssue(issueAri) {
  const query = `
    query merit_development_artifacts($id: ID!) {
      jiraWorkItemDevelopmentArtifacts(id: $id, first: 25) {
        edges {
          node {
            __typename
            ... on ExternalPullRequest {
              id
              title
              displayId
              status
              url
              createdAt
              lastUpdatedAt
            }
            ... on ExternalDeployment {
              id
              displayName
              # state is an enum here and a String on ExternalBuild. GraphQL
              # merges fields by response name across fragments, so ask for
              # aliases; otherwise the whole query fails with FieldsConflict.
              deploymentState: state
              # The environment is what turns "a deployment happened" into
              # "production shipped". A successful deploy to a preview
              # environment is weaker evidence, which the claim reason says.
              environment {
                displayName
                type
              }
              url
              createdAt
            }
            ... on ExternalBuild {
              id
              displayName
              buildState: state
              url
              createdAt
            }
            ... on ExternalCommit {
              id
              displayId
              message
              url
              createdAt
            }
            ... on ExternalBranch {
              id
              displayName
              url
              createdAt
            }
            ... on ExternalDesign {
              id
              displayName
              url
              createdAt
            }
            ... on ExternalRepository {
              id
              name
              url
            }
          }
        }
        pageInfo {
          hasNextPage
          endCursor
        }
      }
    }
  `;

  const result = await runTeamworkGraphQuery(query, { id: issueAri });
  return {
    source: 'teamwork-graph:jiraWorkItemDevelopmentArtifacts',
    ...result,
    artifacts: extractNodes(result, 'jiraWorkItemDevelopmentArtifacts'),
  };
}

/**
 * CLAIM: Dependency — "this is still blocked."
 *
 * `jiraWorkItemHierarchy` returns related work items through child, parent,
 * blocks, blocked-by, and generic issue-link relationships. Calling it once per
 * kind is intentional: the response is a union of JiraWorkItem nodes, so the
 * relationship kind is carried by the arguments, not by a field.
 *
 * For the claim engine the important case is BLOCKED_BY. Each returned blocker
 * carries its own status; a blocker whose status category is `done` no longer
 * blocks anything, which makes the dependency claim false.
 */
export async function fetchDependenciesForIssue(issueAri, kinds) {
  const query = `
    query merit_hierarchy($id: ID!, $kinds: [JiraWorkItemHierarchyKind!]) {
      jiraWorkItemHierarchy(id: $id, first: 25, kinds: $kinds) {
        edges {
          node {
            __typename
            ... on JiraWorkItem {
              id
              issueId
              key
              summary
              issueType { name }
              status {
                name
                statusCategory { key name }
              }
              resolvedAt
              webUrl
            }
          }
        }
        pageInfo {
          hasNextPage
          endCursor
        }
      }
    }
  `;

  const result = await runTeamworkGraphQuery(query, { id: issueAri, kinds });
  return {
    source: `teamwork-graph:jiraWorkItemHierarchy:${kinds.join('+')}`,
    ...result,
    items: extractNodes(result, 'jiraWorkItemHierarchy'),
  };
}

/**
 * CLAIM: Ownership — "the person responsible still owns this area."
 *
 * Two facts decide it:
 *   1. which Atlassian teams the assignee belongs to;
 *   2. which teams are linked to the Jira space the work item lives in.
 *
 * If the assignee is in none of the space's teams, the work item has an owner
 * who is no longer attached to the area: the ownership claim is broken even
 * though the field still shows a name. If the space has no linked teams at
 * all, or either team lookup failed, we cannot adjudicate ownership and must
 * say so rather than invent a verdict.
 */
export async function fetchOwnershipSignals({ userAri, spaceAri }) {
  const result = {
    userAri: userAri ?? null,
    spaceAri: spaceAri ?? null,
    userTeams: { ok: false, status: null, rows: [], errors: [] },
    spaceTeams: { ok: false, status: null, rows: [], errors: [] },
    sharedTeamIds: [],
    adjudicable: false,
  };

  if (userAri) {
    const teams = await runTeamworkGraphQuery(
      `query merit_user_teams($userId: ID!) {
        atlassianUserInTeams(userId: $userId, first: 25) {
          edges {
            node {
              __typename
              ... on AtlassianTeam {
                id
                displayName
                profileUrl
              }
            }
          }
          pageInfo { hasNextPage endCursor }
        }
      }`,
      { userId: userAri }
    );
    result.userTeams = {
      ok: teams.ok,
      status: teams.status,
      rows: extractNodes(teams, 'atlassianUserInTeams'),
      errors: teams.errors,
    };
  }

  if (spaceAri) {
    const teams = await runTeamworkGraphQuery(
      `query merit_space_teams($spaceAri: ID!) {
        atlassianTeamsBySpace(spaceAri: $spaceAri, first: 25) {
          edges {
            node {
              __typename
              ... on AtlassianTeam {
                id
                displayName
                profileUrl
              }
            }
          }
          pageInfo { hasNextPage endCursor }
        }
      }`,
      { spaceAri }
    );
    result.spaceTeams = {
      ok: teams.ok,
      status: teams.status,
      rows: extractNodes(teams, 'atlassianTeamsBySpace'),
      errors: teams.errors,
    };
  }

  const spaceTeamIds = new Set(
    result.spaceTeams.rows.map((team) => team?.id).filter(Boolean)
  );
  result.sharedTeamIds = result.userTeams.rows
    .map((team) => team?.id)
    .filter((id) => spaceTeamIds.has(id));

  // Ownership can only be judged when both team lookups succeeded and the
  // space actually has teams to compare against. An empty list, a query
  // failure, or a missing assignee ARI is "not adjudicable", never "owner is
  // outside the area": a failed read must not turn into a confident break.
  result.adjudicable =
    result.userTeams.ok === true &&
    result.spaceTeams.ok === true &&
    spaceTeamIds.size > 0;
  return result;
}

/**
 * Curated queries all return the same Relay-style shape:
 *   { data: { <field>: { edges: [{ node: {...} }] } } }
 * This pulls the nodes out without assuming which concrete type came back.
 */
function extractNodes(result, fieldName) {
  const edges = result?.data?.[fieldName]?.edges;
  if (!Array.isArray(edges)) {
    return [];
  }
  return edges.map((edge) => edge?.node).filter(Boolean);
}
