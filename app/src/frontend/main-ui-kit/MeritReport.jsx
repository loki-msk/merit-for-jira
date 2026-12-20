import React, { useEffect, useState } from 'react';
import {
  Button,
  Heading,
  Inline,
  Label,
  Link,
  Lozenge,
  SectionMessage,
  Stack,
  Text,
  TextArea,
} from '@forge/react';

/**
 * The Merit Report.
 *
 * One card, one verdict, four claims. The layout is intentionally boring:
 * a reader should be able to answer "should this work continue?" in five
 * seconds, then check any claim that surprised them.
 *
 * Every claim shows three things:
 *   - its status, as both a word and a colour (colour is never the only signal);
 *   - a one-line reason in plain language;
 *   - links to the evidence the graph returned.
 *
 * This component is shared by the issue panel and the global page. It has no
 * data-fetching of its own, which keeps the verdict logic in one place.
 */
export const MeritReport = ({ report, busy, onDecision, decisionResult }) => {
  if (!report) {
    return null;
  }

  if (report.ok === false) {
    return (
      <SectionMessage appearance="error" title="Merit could not read this work item">
        <Stack space="space.100">
          {(report.problems ?? []).map((problem, index) => (
            <Text key={`${index}-${problem}`}>{problem}</Text>
          ))}
        </Stack>
      </SectionMessage>
    );
  }

  const { issue, verdict, claims, record } = report;
  const age =
    issue.ageDays === null || issue.ageDays === undefined
      ? null
      : `${issue.ageDays} day${issue.ageDays === 1 ? '' : 's'} old`;

  return (
    <Stack space="space.200">
      <Stack space="space.050">
        <Inline space="space.100" shouldWrap>
          <Heading size="medium">{issue.key}</Heading>
          <Lozenge appearance={verdict.tone}>{verdict.label}</Lozenge>
        </Inline>
        <Text>{issue.summary}</Text>
        <Text>
          {[issue.status, issue.issueType, age].filter(Boolean).join(' · ')}
        </Text>
        {isHttpUrl(issue.url) && (
          <Text>
            <Link href={issue.url} openNewTab>
              Open {issue.key} in Jira
            </Link>
          </Text>
        )}
      </Stack>

      <SectionMessage
        appearance={sectionTone(verdict.tone)}
        title={`${verdict.label} · ${verdict.counts.holds}/${verdict.counts.total} claims hold`}
      >
        <Text>{verdict.summary}</Text>
      </SectionMessage>

      <Stack space="space.150">
        {claims.map((claim) => (
          <ClaimCard key={claim.id} claim={claim} />
        ))}
      </Stack>

      {record && (
        <SectionMessage appearance="information" title={`Recorded: ${record.decisionLabel ?? record.decision}`}>
          <Stack space="space.050">
            <Text>{formatDateTime(record.decidedAt)}</Text>
            {record.note && <Text>{record.note}</Text>}
            <Text>
              Verdict at decision time: {record.verdict?.label ?? 'unknown'}.
            </Text>
          </Stack>
        </SectionMessage>
      )}

      {onDecision && (
        <DecisionPanel
          issueKey={issue.key}
          busy={busy}
          onDecision={onDecision}
          decisionResult={decisionResult}
        />
      )}

      {(report.problems ?? []).length > 0 && (
        <Stack space="space.050">
          <Text>Graph notes</Text>
          {report.problems.map((problem, index) => (
            <Text key={`problem-${index}`}>{problem}</Text>
          ))}
        </Stack>
      )}
    </Stack>
  );
};

/**
 * One claim, with its evidence.
 */
const ClaimCard = ({ claim }) => {
  const evidence = Array.isArray(claim.evidence) ? claim.evidence : [];

  return (
    <SectionMessage
      appearance={sectionTone(claim.tone)}
      title={`${claim.type} · ${claim.statusLabel}`}
    >
      <Stack space="space.100">
        <Text>{claim.reason}</Text>

        {evidence.length > 0 && (
          <Stack space="space.050">
            <Text>Evidence</Text>
            <Inline space="space.100" shouldWrap>
              {evidence.map((item, index) =>
                isHttpUrl(item?.url) ? (
                  <Text key={`${claim.id}-${index}-${item.label}`}>
                    <Link href={item.url} openNewTab>
                      {item.label}
                    </Link>
                  </Text>
                ) : (
                  <Text key={`${claim.id}-${index}-${item.label}`}>
                    {item.label}
                  </Text>
                )
              )}
            </Inline>
          </Stack>
        )}

        <Text>
          Checked {formatDateTime(claim.checkedAt)} · {claim.source}
        </Text>
      </Stack>
    </SectionMessage>
  );
};

/**
 * The four decisions, each with a one-line consequence.
 *
 * These are always human-triggered. The note is optional here but is the part a
 * future reader will actually thank you for, so it is encouraged in the copy.
 */
const DecisionPanel = ({ issueKey, busy, onDecision, decisionResult }) => {
  const [note, setNote] = useState('');

  // Clear the note when the user moves to another work item, so a comment
  // written for one ticket can never be recorded against another.
  useEffect(() => {
    setNote('');
  }, [issueKey]);

  const act = (decision) => {
    onDecision(decision, note);
  };

  return (
    <Stack space="space.150">
      <Heading size="small">Decide</Heading>
      <Text>
        Merit records the verdict, the evidence and your decision on this work
        item, then posts a cited audit comment.
      </Text>

      <Label labelFor="merit-decision-note">
        Why? (optional, recorded in the audit comment)
      </Label>
      <TextArea
        id="merit-decision-note"
        name="merit-decision-note"
        value={note}
        onChange={(event) => setNote(event?.target?.value ?? '')}
        placeholder="e.g. The goal was archived last quarter; closing as no longer needed."
      />

      <Inline space="space.100" shouldWrap>
        <Button appearance="primary" onClick={() => act('keep')} isDisabled={busy}>
          Still needed
        </Button>
        <Button onClick={() => act('reconfirm')} isDisabled={busy}>
          Re-confirm
        </Button>
        <Button onClick={() => act('rescope')} isDisabled={busy}>
          Re-scope
        </Button>
        <Button appearance="danger" onClick={() => act('close')} isDisabled={busy}>
          Close as unmerited
        </Button>
      </Inline>

      {decisionResult && !decisionResult.ok && (
        <SectionMessage appearance="error" title="Decision not recorded">
          <Text>{decisionResult.error}</Text>
        </SectionMessage>
      )}

      {decisionResult?.ok && (
        <SectionMessage appearance="success" title="Decision recorded">
          <Stack space="space.050">
            <Text>
              {decisionResult.record?.decisionLabel ?? 'Decision'} was stored on
              this work item.
            </Text>
            {decisionResult.comment?.ok === false && (
              <Text>
                The decision was stored, but the audit comment failed:{' '}
                {decisionResult.comment.error}
              </Text>
            )}
            {decisionResult.transition?.attempted &&
              decisionResult.transition.ok === false && (
                <Text>
                  The workflow did not allow the status change:{' '}
                  {decisionResult.transition.error}
                </Text>
              )}
            {decisionResult.transition?.ok && (
              <Text>
                Status moved to {decisionResult.transition.to ?? 'done'}.
              </Text>
            )}
          </Stack>
        </SectionMessage>
      )}
    </Stack>
  );
};

/**
 * SectionMessage has five semantic appearances; our verdict tones are the three
 * status colours. "danger" is the lozenge word for the same idea as "error" in
 * a section message, so translate at the boundary instead of leaking two
 * vocabularies into the claim engine.
 */
function sectionTone(tone) {
  if (tone === 'danger') {
    return 'error';
  }
  return tone ?? 'information';
}

function isHttpUrl(value) {
  return typeof value === 'string' && /^https?:\/\//i.test(value);
}

function formatDateTime(value) {
  if (!value) {
    return 'unknown time';
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return String(value);
  }
  return date.toLocaleString('en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}
