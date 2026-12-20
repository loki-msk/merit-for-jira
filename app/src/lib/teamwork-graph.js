import api from '@forge/api';

/**
 * Thin wrapper around Forge's Teamwork Graph client.
 *
 * Why this exists:
 * - `api.asUser().requestTeamworkGraph()` returns a fetch-style Response, so
 *   every caller would otherwise repeat the same JSON/error plumbing.
 * - Teamwork Graph can return HTTP 200 *and* a GraphQL `errors` array, or an
 *   empty result because a scope was never granted. Collapsing that into one
 *   shape keeps the claim engine honest about what it actually received.
 *
 * The returned object is deliberately plain data: it is safe to send straight
 * to a UI Kit frontend through a resolver.
 */
export async function runTeamworkGraphQuery(query, variables = {}) {
  const response = await api.asUser().requestTeamworkGraph(query, variables);
  const rawText = await response.text();

  let body = null;
  try {
    body = JSON.parse(rawText);
  } catch {
    // A non-JSON body almost always means a gateway/auth problem, not a
    // graph problem. Keep the raw text so the UI can show the real message.
    body = { raw: rawText };
  }

  const graphQlErrors = Array.isArray(body?.errors) ? body.errors : [];

  return {
    // HTTP 200 with a GraphQL `errors` array is a failed read, not an empty
    // result. Treating it as success would let a broken query masquerade as
    // "no data" and turn an unverifiable claim into a confident hold.
    ok: response.ok && graphQlErrors.length === 0,
    status: response.status,
    data: body?.data ?? null,
    errors: graphQlErrors,
    raw: body,
  };
}
