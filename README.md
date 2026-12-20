# Merit for Jira

**Every ticket has to keep its merit.**

They ask how old it is. Merit asks whether it's still true.

Merit is a Forge app for Jira Cloud. It reads the assumptions behind a work item — the outcome it serves, whether it has already shipped, what it is waiting on, and who owns it — tests each one against real Jira and Teamwork Graph data, and returns a verdict with evidence. A person then makes the decision, and Merit records it on the work item itself.

```
Merited      every load-bearing claim holds
At risk      nothing is broken, but at least one claim cannot be settled
Unmerited    at least one claim is broken
```

No auto-closing. No scoring by age. No LLM deciding what is true.

---

## The problem

Backlog triage tools ask how long a ticket has been untouched. Age is a bad proxy for truth. A two-year-old ticket can still be exactly the right work, and a three-month-old ticket can be describing something that already shipped.

Atlassian's own research makes the gap concrete: as teams hand work to AI agents, agent-ready tickets are the bottleneck. An agent that confidently builds from a ticket whose premise is no longer true is worse than an agent that stops and asks.

Merit's unit of analysis is not the ticket and not the approval. It is the **claim**: a specific assumption that justifies the work existing.

---

## What Merit checks

| Claim | The assumption | Evidence Merit reads | It breaks when |
|---|---|---|---|
| **Outcome** | The goal this work serves still matters. | Teamwork Graph `jiraWorkItemGoals` (name, archived flag, due dates, owner). | Every linked goal is archived. A passed due date is surfaced as context, never treated as a break. |
| **Delivery** | Nobody has already shipped this. | Teamwork Graph `jiraWorkItemDevelopmentArtifacts` — pull requests, deployments, commits, branches, builds. | A pull request is `MERGED`, or a deployment's state is `SUCCESSFUL`. Open PRs, builds, commits, branches and in-progress deployments mean work is in progress, so the claim still holds. |
| **Dependency** | The work it waits on is still open. | Teamwork Graph `jiraWorkItemHierarchy(BLOCKED_BY)`; falls back to Jira issue links (`inwardIssue` on a `Blocks` link) when the graph query is unavailable. | Every blocker it is blocked by is already in a done status. One open blocker still holds; done siblings are named so the links can be tidied. |
| **Ownership** | The person responsible still owns the area. | Teamwork Graph `atlassianUserInTeams` and `atlassianTeamsBySpace`, plus the assignee's Jira account state and goal owner. | The assignee's account is deactivated; or the Jira space has linked teams and the assignee belongs to none of them. Unassigned work, or a space with no linked teams and no goal-owner match, is `unverifiable`, not broken. |

Each claim returns one of three statuses:

- **Holds** — the evidence says the assumption is still true.
- **Broken** — the evidence says the world changed and the work no longer means what the ticket says.
- **Unverifiable** — the data needed to settle it is missing or could not be read. Merit says so instead of guessing.

The verdict is then mechanical:

- any claim **broken** → **Unmerited**
- no claim broken, at least one **unverifiable** → **At risk**
- every claim **holds** → **Merited**

This is the central design rule: **the model may propose claims; the graph adjudicates them.** In this build, claim extraction is deterministic over the work item's linked data and verdicts are produced only by the claim engine in `app/src/lib/claims.js`. No model output can flip a verdict.

---

## What the product does

Two surfaces share the same report component and the same verdict engine, so a verdict cannot disagree depending on where it was opened.

### Check a work item (global page)

Enter a key or open the Jira app. Merit builds a **Merit Report**:

- the work item key, verdict, summary, status, type and age in days;
- a one-line verdict summary naming the most important broken claim first;
- one card per claim with its status, a plain-language reason, **links to the evidence**, the check timestamp and the data source;
- **Graph notes** if part of the graph could not be read or a fallback was used;
- a **Decide** panel with four human actions: *Still needed*, *Re-confirm*, *Re-scope*, *Close as unmerited*, plus an optional note.

The age is shown as context. It has no weight in the verdict.

### Issue panel

The same Merit Report appears inside a Jira work item, using the panel's own context (no typing a key). It has the same decisions and a *Recheck now* button.

### Review a project

Enter a project key and Merit reads up to 8 open work items (most recently updated first, so the request finishes inside one call), builds a full report for each, and returns:

- the **merit rate** — how many reviewed items are Merited;
- counts of **Unmerited**, **At risk** and **Merited**;
- the items sorted by decision need: broken claims first, then unsettled claims, then healthy work; oldest first within a group;
- an **Open report** button that switches to the full report for that item.

### Recording a human decision

Decisions are always triggered by a person. When someone decides:

1. Merit rebuilds the report so the record cites the evidence at decision time.
2. It writes the **Merit Record** to the issue as the `merit.record` issue property — verdict, claim statuses, reasons, evidence links, decision, note, decided-at time.
3. It posts an **audit comment** in Atlassian Document Format with the same claim statuses and citations.
4. For *Close as unmerited*, it also asks Jira for an available transition to a done-category status and moves the issue if the workflow allows it. If the workflow does not allow it, the decision is still recorded and the result says the status change was not available.

There is no external backend and no second database. The record travels with the work item.

---

## How it is built

```
app/
  manifest.yml                    Forge modules and least-privilege scopes
  src/
    frontend/main-ui-kit/
      jira-global-page.jsx        global page: check a work item / review a project
      jira-issue-panel.jsx        issue panel wrapper
      MeritReport.jsx             shared report + claim cards + decision panel
      ProjectReview.jsx           project review list and merit rate
    resolvers/
      jira-global-page.js         getMeritReportForKey, recordMeritDecisionForKey, reviewMeritProject
      jira-issue-panel.js         getMeritReport, recordMeritDecision
    lib/
      claims.js                   pure claim engine and verdict logic (no I/O)
      signals.js                  Teamwork Graph queries and ARI builders
      teamwork-graph.js           Forge Teamwork Graph client wrapper
      merit-report.js             orchestration, Jira REST fallback, record/comment/transition writes
      project-review.js           project review aggregation and ordering
```

**Platform pieces used**

- **Forge UI Kit 2** (`@forge/react`) and **native rendering** for both modules — no Custom UI, no `<div>`, no external UI framework.
- **Forge resolvers** (`@forge/resolver`) for all data access. Every Jira and Teamwork Graph call runs as the invoking user with `api.asUser()`, so Jira's own permissions decide what each person can see.
- **Teamwork Graph** via `api.asUser().requestTeamworkGraph(...)` for goals, development artifacts, teams, and dependency traversal.
- **Jira REST API** for issue lookup, issue links (dependency fallback), issue properties, ADF comments and workflow transitions.
- **Issue properties** for durable Merit Records; **ADF comments** for the human-readable audit trail.

**Scopes**

- `read:jira-work`, `write:jira-work` — read work items, write the record property, audit comment and optional transition.
- `read:graph:issue:jira`, `read:graph:issue-status:jira`, `read:graph:project:jira`, `read:graph:user:atlassian`, `read:graph:goal:atlassian`, `read:graph:team:atlassian` — Teamwork Graph object types used by the claims.
- `read:deployment-info:jira` — lets the graph resolve deployments recorded in Jira itself (for example through the Deployments REST API). Without it, those artifacts come back as null nodes and the whole artifact read fails.
- `read:graph:pull-request:external`, `commit`, `branch`, `build`, `deployment`, `design`, `repository` — Delivery artifacts, including deployments that reached Jira through a connected tool or its Deployments API.

**Runs on Atlassian.** No external backend, no egress, no stored credentials. Every record lives on the Jira issue.

---

## Honest failure behaviour

Merit is designed to be trusted when it says "I don't know":

- **HTTP 200 with GraphQL errors is a failure, not an empty result.** `teamwork-graph.js` treats a non-empty `errors` array as a failed read so a broken query cannot silently become "no data".
- **Delivery absence is a deliberate asymmetry.** No linked artifact is treated as "nothing shipped yet" (holds, medium confidence), because a false break could close work that is still needed. A failed artifact query is unverifiable, because the evidence was never read.
- **Unarchived but overdue goals hold.** Plenty of goals run late and are still the reason the work exists. The passed date is shown, not scored.
- **A space with no linked teams cannot break Ownership.** That case is unverifiable unless the assignee owns the linked goal.
- **Teamwork Graph Preview limitations are contained.** On the demo site, the preview's `jiraWorkItemHierarchy` query returns `OperationNotSupported` for `BLOCKED_BY`/`BLOCKS`. Merit falls back to the issue's `issuelinks` from Jira REST, reads blocker status from the same response, marks the claim source as `jira-rest:issuelinks`, and notes the fallback under Graph notes. The other three claims remain graph-backed.
- **Partial failures degrade per claim.** The four sources run with `Promise.allSettled`; one failed source weakens one claim rather than blanking the report.

---

## Demo data

The demo site is a provisioned Jira Cloud site, not a customer tenant. Its work items and goals are seed data; the relationships used in the demo were created in Jira itself:

- **`PLAT-33506` — Setup product feature improvement** (created Apr 2025, about 611 days old). Linked to an active goal, assigned to the goal owner, no blockers, no development artifacts → **Merited**.
- **`MOBL-56` — User Interface Revisions** (created Oct 2026, about 79 days old). A successful `Production` deployment (`UI revisions v2.4.0`) is linked → Delivery broken → **Unmerited**. A recent ticket that age-based tools would not flag.
- **`PLAT-33508` — Commerce app connector buildout** (about 611 days old). Still marked as blocked by `PLAT-33507`, which is already **Done** → Dependency broken → **Unmerited**. An old ticket that age-based tools would flag for the wrong reason, and Merit flags for the right one.
- **`PLAT-33509` — Salesforce service connector patch**. Blocked by `PLAT-33508`, which is still open → Dependency holds. No goal linked and no team linked to the space → Outcome and Ownership unverifiable → **At risk**.

The point of the contrast: age and merit are not the same thing in either direction.

---

## Run it locally

Requirements: Node.js (Forge CLI warns on Node 26 but works), Forge CLI, and an Atlassian account that can install development apps on a Jira Cloud site.

```bash
cd app
npm install
forge login
forge deploy --non-interactive -e development
forge install --non-interactive --site https://YOUR-SITE.atlassian.net --product jira --environment development
```

On the Jira site:

- **Apps → Merit** opens the global page (check a work item, or review a project).
- Open any work item and find **Merit** in the apps/issue panel area for the panel view.

The app requires the Teamwork Graph scopes listed in `manifest.yml`. On a site where those scopes are not granted or Teamwork Graph returns no data, the affected claims show up as **Unverifiable** and the report says why.

---

## Limitations and what is next

This submission is deliberately scoped to the decision loop.

- **No Rovo agent or MCP server in this build.** The verdict engine is already separated from transport, so the next step is an agent that rechecks open work and an MCP tool (`check_merit`) that lets a coding agent ask whether a ticket is still true before starting. Neither is claimed here.
- **Teamwork Graph is in Preview.** Curated queries cap at 25 rows and silently drop object types whose scope is missing. Merit requests each type explicitly. The hierarchy dependency query is unavailable on the demo site today, so the REST fallback is what the demo exercises.
- **Ownership is only as good as the tenant's team data.** A Jira space with no linked Atlassian teams cannot produce a team-overlap verdict; the goal-owner check still applies.
- **Goals can only be linked by hand today.** Merit reads linked goals; it does not create links.
- **Project review is bounded to 8 items per run** so it returns in one request. The UI says when the project has more open work than it reviewed.
- **No scheduled rechecks.** Rechecking is on demand in this build.

Merit is not a plan generator and not an age-based backlog cleaner. It asks a narrower question that existing tools do not: **are the assumptions behind this ticket still true, and who is going to decide what happens if they are not?**

---

## License

MIT — see [LICENSE](LICENSE).
