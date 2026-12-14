import type { APIRequestContext } from '@playwright/test';

export type GqlResult<T = any> = { status: number; data?: T; errors?: { message: string }[] };

/** Calls the local worker's GraphQL endpoint with the request context's session cookie. */
export async function gql<T = any>(
  request: APIRequestContext,
  operationName: string,
  query: string,
  variables: Record<string, unknown> = {},
  endpoint: '/graphql' | '/metadata' = '/graphql',
): Promise<GqlResult<T>> {
  const response = await request.post(endpoint, { data: { operationName, query, variables } });
  let body: any = {};
  try { body = await response.json(); } catch { body = { errors: [{ message: `non-JSON ${response.status()}` }] }; }
  return { status: response.status(), data: body.data, errors: body.errors };
}

export function must<T>(result: GqlResult<T>, label: string): T {
  if (result.status !== 200 || result.errors?.length || !result.data) {
    throw new Error(`${label} failed: ${result.status} ${JSON.stringify(result.errors ?? result.data)}`);
  }
  return result.data;
}
