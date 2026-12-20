import React, { useState } from 'react';
import ForgeReconciler, {
  Button,
  Heading,
  Inline,
  Label,
  SectionMessage,
  Spinner,
  Stack,
  Text,
  Textfield,
} from '@forge/react';
import { invoke } from '@forge/bridge';
import { MeritReport } from './MeritReport';
import { ProjectReview } from './ProjectReview';

/**
 * The Merit global page.
 *
 * Two modes share one verdict engine:
 *
 *   Check a work item   one Merit Report with evidence and a human decision
 *   Review a project    open work sorted by broken claims, plus the merit rate
 *
 * The issue panel embeds the same MeritReport component, so a verdict cannot
 * disagree depending on where it was opened.
 */
const App = () => {
  const [mode, setMode] = useState('check');

  const [issueKey, setIssueKey] = useState('');
  const [report, setReport] = useState(null);
  const [loading, setLoading] = useState(false);
  const [failure, setFailure] = useState(null);
  const [busy, setBusy] = useState(false);
  const [decisionResult, setDecisionResult] = useState(null);

  const [projectKey, setProjectKey] = useState('');
  const [review, setReview] = useState(null);
  const [reviewing, setReviewing] = useState(false);
  const [reviewFailure, setReviewFailure] = useState(null);

  const check = async (key = issueKey) => {
    const normalized = key.trim().toUpperCase();
    if (!normalized) {
      setFailure('Enter a work item key, for example PLAT-33506.');
      return;
    }

    setIssueKey(normalized);
    // Drop any report from a previous key so a failed lookup cannot leave an
    // older verdict on screen under the new key's error message.
    setReport(null);
    setLoading(true);
    setFailure(null);
    setDecisionResult(null);

    try {
      const result = await invoke('getMeritReportForKey', {
        issueKey: normalized,
      });
      setReport(result);
    } catch (error) {
      setFailure(error?.message ?? String(error));
    } finally {
      setLoading(false);
    }
  };

  const decide = async (decision, note) => {
    if (!report?.issue?.key) {
      return;
    }

    setBusy(true);
    setDecisionResult(null);
    try {
      const result = await invoke('recordMeritDecisionForKey', {
        issueKey: report.issue.key,
        decision,
        note,
      });
      if (result?.ok) {
        await check(report.issue.key);
      }
      // Keep the result visible after the recheck. The rebuild clears
      // decisionResult while loading, and a successful close should still be
      // able to say that the status transition happened.
      setDecisionResult(result);
    } catch (error) {
      setDecisionResult({
        ok: false,
        error: error?.message ?? String(error),
      });
    } finally {
      setBusy(false);
    }
  };

  const runReview = async () => {
    const normalized = projectKey.trim().toUpperCase();
    if (!normalized) {
      setReviewFailure('Enter a project key, for example PLAT.');
      return;
    }

    setProjectKey(normalized);
    setReview(null);
    setReviewing(true);
    setReviewFailure(null);
    try {
      const result = await invoke('reviewMeritProject', {
        projectKey: normalized,
      });
      setReview(result);
    } catch (error) {
      setReviewFailure(error?.message ?? String(error));
    } finally {
      setReviewing(false);
    }
  };

  const openFromReview = (key) => {
    setMode('check');
    check(key);
  };

  return (
    <Stack space="space.300">
      <Stack space="space.050">
        <Heading size="large">Merit</Heading>
        <Text>Every ticket has to keep its merit.</Text>
        <Text>
          They ask how old it is. Merit asks whether it's still true. It tests
          the assumptions behind a work item against Teamwork Graph, then asks
          a person to decide.
        </Text>
      </Stack>

      <Inline space="space.100" shouldWrap>
        <Button
          appearance={mode === 'check' ? 'primary' : 'default'}
          onClick={() => setMode('check')}
        >
          Check a work item
        </Button>
        <Button
          appearance={mode === 'review' ? 'primary' : 'default'}
          onClick={() => setMode('review')}
        >
          Review a project
        </Button>
      </Inline>

      {mode === 'check' && (
        <Stack space="space.200">
          <Stack space="space.100">
            <Label labelFor="merit-issue-key">Work item key</Label>
            <Textfield
              id="merit-issue-key"
              name="merit-issue-key"
              value={issueKey}
              onChange={(event) => setIssueKey(event?.target?.value ?? '')}
              placeholder="PLAT-33506"
            />
            <Inline space="space.100" shouldWrap>
              <Button
                appearance="primary"
                onClick={() => check()}
                isDisabled={loading || busy}
              >
                Check merit
              </Button>
              {report?.issue?.key && (
                <Button
                  appearance="subtle"
                  onClick={() => check(report.issue.key)}
                  isDisabled={loading || busy}
                >
                  Recheck now
                </Button>
              )}
            </Inline>
          </Stack>

          {failure && (
            <SectionMessage appearance="error" title="Merit could not answer">
              <Text>{failure}</Text>
            </SectionMessage>
          )}

          {loading && (
            <Inline space="space.100">
              <Spinner size="medium" />
              <Text>
                Reading goals, development artifacts, blockers and ownership…
              </Text>
            </Inline>
          )}

          {!loading && report && (
            <MeritReport
              report={report}
              busy={busy}
              onDecision={decide}
              decisionResult={decisionResult}
            />
          )}

          {!report && !loading && !failure && (
            <SectionMessage appearance="information" title="What Merit checks">
              <Stack space="space.050">
                <Text>
                  Outcome: the goal this work serves has not been archived.
                </Text>
                <Text>
                  Delivery: no merged pull request or successful deployment
                  already shipped it.
                </Text>
                <Text>
                  Dependency: the work it waits on is still open, not already
                  finished.
                </Text>
                <Text>
                  Ownership: the assignee owns the goal this work serves, or
                  shares a team with the area.
                </Text>
              </Stack>
            </SectionMessage>
          )}
        </Stack>
      )}

      {mode === 'review' && (
        <Stack space="space.200">
          <Stack space="space.100">
            <Label labelFor="merit-project-key">Project key</Label>
            <Textfield
              id="merit-project-key"
              name="merit-project-key"
              value={projectKey}
              onChange={(event) => setProjectKey(event?.target?.value ?? '')}
              placeholder="PLAT"
            />
            <Button
              appearance="primary"
              onClick={runReview}
              isDisabled={reviewing}
            >
              Run Merit Review
            </Button>
          </Stack>

          {reviewFailure && (
            <SectionMessage appearance="error" title="Merit Review failed">
              <Text>{reviewFailure}</Text>
            </SectionMessage>
          )}

          {reviewing && (
            <Inline space="space.100">
              <Spinner size="medium" />
              <Text>
                Building a Merit Report for each open work item. This can take a
                few seconds.
              </Text>
            </Inline>
          )}

          {!reviewing && review && (
            <ProjectReview
              review={review}
              onOpenIssue={openFromReview}
              busy={reviewing}
            />
          )}

          {!review && !reviewing && !reviewFailure && (
            <Text>
              Reviews the most recently updated open work items in one project.
              Broken claims are listed first, then work Merit cannot settle,
              then work whose claims all hold.
            </Text>
          )}
        </Stack>
      )}
    </Stack>
  );
};

ForgeReconciler.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
