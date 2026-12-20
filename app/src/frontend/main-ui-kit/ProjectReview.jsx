import React from 'react';
import {
  Button,
  Heading,
  Inline,
  Lozenge,
  SectionMessage,
  Stack,
  Text,
} from '@forge/react';

/**
 * Merit Review for one project.
 *
 * The verdict is the unit of the page. A review does not open with a chart; it
 * opens with the merit rate and the three groups of work: broken, unsettled,
 * healthy. The numbers only exist to help someone decide what to open first.
 */
export const ProjectReview = ({ review, onOpenIssue, busy }) => {
  if (!review) {
    return null;
  }

  if (review.ok === false && (review.problems ?? []).length > 0) {
    return (
      <SectionMessage
        appearance="error"
        title={`Could not review ${review.projectKey ?? 'that project'}`}
      >
        <Stack space="space.050">
          {(review.problems ?? []).map((problem, index) => (
            <Text key={`${index}-${problem}`}>{problem}</Text>
          ))}
        </Stack>
      </SectionMessage>
    );
  }

  const counts = review.counts ?? { total: 0, merited: 0, atRisk: 0, unmerited: 0 };
  const reports = Array.isArray(review.reports) ? review.reports : [];
  const total = counts.total;
  const meritRate = review.meritRate;
  const problems = review.problems ?? [];

  return (
    <Stack space="space.200">
      <Stack space="space.050">
        <Heading size="medium">Merit Review · {review.projectKey}</Heading>
        <Text>
          {total === 0
            ? 'This project has no open work items to review.'
            : `${total} open work item${total === 1 ? '' : 's'} checked.${
                review.truncated
                  ? ' This project has more open work than this review covered; the most recently updated items were checked first.'
                  : ''
              }`}
        </Text>
      </Stack>

      {total > 0 && (
        <Stack space="space.100">
          <Heading size="small">
            Merit rate: {meritRate}% ({counts.merited} of {total} merited)
          </Heading>
          <Inline space="space.100" shouldWrap>
            <Lozenge appearance="danger">
              Unmerited {counts.unmerited}
            </Lozenge>
            <Lozenge appearance="warning">
              At risk {counts.atRisk}
            </Lozenge>
            <Lozenge appearance="success">
              Merited {counts.merited}
            </Lozenge>
          </Inline>
          <Text>
            Sorted by decision: broken claims first, then unsettled claims, then
            healthy work.
          </Text>
        </Stack>
      )}

      {reports.map((report) => {
        const { issue, verdict } = report;
        return (
          <Stack key={issue.key} space="space.050">
            <Inline space="space.100" shouldWrap>
              <Lozenge appearance={verdict.tone}>{verdict.label}</Lozenge>
              <Text>
                {issue.key} · {issue.summary}
              </Text>
            </Inline>
            <Text>
              {[
                issue.status,
                issue.ageDays == null ? null : `${issue.ageDays} days old`,
                verdict.summary,
              ]
                .filter(Boolean)
                .join(' · ')}
            </Text>
            <Button
              appearance="subtle"
              onClick={() => onOpenIssue(issue.key)}
              isDisabled={busy}
            >
              Open report
            </Button>
          </Stack>
        );
      })}

      {problems.length > 0 && (
        <SectionMessage appearance="warning" title="Some claims could not be built">
          <Stack space="space.050">
            {problems.slice(0, 6).map((problem, index) => (
              <Text key={`review-problem-${index}`}>{problem}</Text>
            ))}
          </Stack>
        </SectionMessage>
      )}
    </Stack>
  );
};
