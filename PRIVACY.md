# Privacy policy — Merit for Jira

**Effective date:** 21 December 2026

Merit for Jira is a Forge app for Jira Cloud published for the Codegeist 2026 hackathon.
This policy explains what the app reads, what it stores, and where that data lives.

## What Merit accesses

When a user runs a check or a project review, Merit reads the following from the
customer's own Atlassian site, using the permissions approved by the site admin at
installation:

- Jira work items, their fields, issue links, parent, comments, transitions and issue
  properties (`read:jira-work`)
- Goals, work items, issue status, projects, users, teams and development artifacts
  (pull requests, commits, branches, builds, deployments, designs, repositories) linked
  to the work item in Teamwork Graph (read-only `read:graph:*` scopes)

Merit reads this data only to evaluate the four claims (Outcome, Delivery, Dependency,
Ownership) and show the evidence behind each verdict.

## What Merit stores

Merit stores data in only one place: inside the customer's own Jira site.

- When a person records a decision, Merit writes a `merit.record` issue property on that
  issue. It contains the verdict, the four claim statuses and reasons, supporting evidence
  URLs, the decision, the note, a timestamp, and the Atlassian account ID of the person who
  recorded the decision.
- Merit posts one audit comment on the issue that cites the same evidence and decision.

Merit does not send this data anywhere else. It has no external server, no external
database, no egress, no analytics, no telemetry and no third-party integrations. The app
developer does not receive, view or collect any customer data. Merit does not sell or share
data with anyone.

## Data retention and deletion

The `merit.record` property and the audit comment remain in the customer's Jira site until
a site admin or the issue's user deletes them. Uninstalling the app does not remove data
that was written to Jira. To remove a recorded decision, delete the `merit.record` issue
property and the corresponding Merit comment from the issue. No copy exists anywhere else.

## Changes

Any change to this policy will be published in this file in the project repository.

## Contact

Questions about privacy can be raised at
https://github.com/loki-msk/merit-for-jira/issues
