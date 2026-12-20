import React, { useEffect, useState } from 'react';
import ForgeReconciler, {
  Button,
  Inline,
  SectionMessage,
  Spinner,
  Stack,
  Text,
} from '@forge/react';
import { invoke } from '@forge/bridge';
import { MeritReport } from './MeritReport';

/**
 * The issue panel.
 *
 * The panel is attached to one work item, so it does not ask for a key. It
 * loads the same Merit Report the global page uses and offers the same
 * decisions. If the graph is unavailable, it says so rather than showing a
 * blank card that looks like "no problems found".
 */
const App = () => {
  const [report, setReport] = useState(null);
  const [failure, setFailure] = useState(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [decisionResult, setDecisionResult] = useState(null);

  const load = async () => {
    setLoading(true);
    setFailure(null);
    setDecisionResult(null);
    try {
      const result = await invoke('getMeritReport');
      setReport(result);
    } catch (error) {
      setFailure(error?.message ?? String(error));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    load();
  }, []);

  const decide = async (decision, note) => {
    setBusy(true);
    setDecisionResult(null);
    try {
      const result = await invoke('recordMeritDecision', { decision, note });
      if (result?.ok) {
        // Rebuild the report so the new record and any status transition are
        // visible immediately. The decision result already contains the record,
        // but the issue status is owned by Jira, not by the decision payload.
        await load();
      }
      // Set after load(), which clears decisionResult while it rechecks, so a
      // successful close can still report whether the workflow moved.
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

  if (failure) {
    return (
      <SectionMessage appearance="error" title="Merit could not start">
        <Text>{failure}</Text>
      </SectionMessage>
    );
  }

  if (loading && !report) {
    return (
      <Stack space="space.200" alignInline="center">
        <Spinner size="medium" />
        <Text>Checking the assumptions behind this work item…</Text>
      </Stack>
    );
  }

  return (
    <Stack space="space.150">
      <MeritReport
        report={report}
        busy={busy || loading}
        onDecision={decide}
        decisionResult={decisionResult}
      />
      {loading && report && (
        <Inline space="space.100">
          <Spinner size="small" />
          <Text>Rechecking…</Text>
        </Inline>
      )}
      <Button appearance="subtle" onClick={load} isDisabled={loading || busy}>
        Recheck now
      </Button>
    </Stack>
  );
};

ForgeReconciler.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
