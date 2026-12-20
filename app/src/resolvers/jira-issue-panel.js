import Resolver from '@forge/resolver';
import { collectMeritReport, applyMeritDecision } from '../lib/merit-report';

const resolver = new Resolver();

/**
 * The issue panel's read path.
 *
 * Forge already knows which work item the panel is attached to, so the user
 * never has to type a key here. The panel context supplies the key and the
 * numeric id; the cloud id comes from the invocation context.
 */
resolver.define('getMeritReport', async (req) => {
  const context = req.context ?? {};
  const issue = context.extension?.issue ?? {};

  return collectMeritReport({
    cloudId: context.cloudId ?? context.extension?.cloudId ?? null,
    issueKey: issue.key ?? null,
    issueId: issue.id ?? null,
  });
});

/**
 * The issue panel's write path.
 *
 * This is only ever called from a button a person pressed. Merit never writes
 * to Jira on a schedule or from an agent without a human choosing the decision.
 */
resolver.define('recordMeritDecision', async (req) => {
  const context = req.context ?? {};
  const issue = context.extension?.issue ?? {};

  return applyMeritDecision({
    cloudId: context.cloudId ?? context.extension?.cloudId ?? null,
    issueKey: issue.key ?? null,
    issueId: issue.id ?? null,
    decision: req.payload?.decision ?? null,
    note: req.payload?.note ?? null,
    accountId: context.accountId ?? null,
  });
});

export const handler = resolver.getDefinitions();
