import Resolver from '@forge/resolver';
import { collectMeritReport, applyMeritDecision } from '../lib/merit-report';
import { reviewProject } from '../lib/project-review';

const resolver = new Resolver();

/**
 * PRODUCT: build a Merit Report for a key typed by the user.
 *
 * This uses exactly the same report code as the issue panel, so the verdict
 * cannot drift between the two surfaces.
 */
resolver.define('getMeritReportForKey', async (req) => {
  const context = req.context ?? {};
  const issueKey = (req.payload?.issueKey ?? '').trim().toUpperCase();

  if (!issueKey) {
    return {
      ok: false,
      problems: ['Enter a work item key, for example PLAT-33506.'],
    };
  }

  return collectMeritReport({
    cloudId: context.cloudId ?? context.extension?.cloudId ?? null,
    issueKey,
  });
});

/**
 * PRODUCT: record a human decision from the global page.
 *
 * The issue panel has its own definition with the same behaviour; the
 * duplication is only the context plumbing, not the decision logic.
 */
resolver.define('recordMeritDecisionForKey', async (req) => {
  const context = req.context ?? {};
  const issueKey = (req.payload?.issueKey ?? '').trim().toUpperCase();

  return applyMeritDecision({
    cloudId: context.cloudId ?? context.extension?.cloudId ?? null,
    issueKey,
    decision: req.payload?.decision ?? null,
    note: req.payload?.note ?? null,
    accountId: context.accountId ?? null,
  });
});

/**
 * PRODUCT: the project Merit Review.
 *
 * Reads open work in a project and returns one report per item, plus the
 * merit rate. Bounded to a small number of items so the request finishes
 * inside one resolver call and the reader gets an answer now.
 */
resolver.define('reviewMeritProject', async (req) => {
  const context = req.context ?? {};

  return reviewProject({
    cloudId: context.cloudId ?? context.extension?.cloudId ?? null,
    projectKey: req.payload?.projectKey ?? null,
    limit: req.payload?.limit ?? 8,
  });
});

export const handler = resolver.getDefinitions();
