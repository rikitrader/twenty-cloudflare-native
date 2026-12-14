import { clickCell, expect, settle, test } from '../support/fixtures';
import { gql } from '../support/gql';

test('workflows: list, open editor, run a manual workflow', async ({ page, shot }) => {
  await page.goto('/objects/workflows');
  await settle(page, 2000);
  await shot('workflows-list');
  const create = page.getByRole('button', { name: /Create new Workflow|New Workflow|New record/i }).first();
  if (await create.isVisible().catch(() => false)) {
    await create.click();
  } else {
    // No header "New" button: fall back to the command menu's create action.
    await page.getByRole('button', { name: 'Command Menu' }).click().catch(() => undefined);
    await settle(page, 800);
    await shot('workflows-command-menu');
    const createAction = page.getByText(/^(Create|New) Workflow$/i).first();
    await expect(createAction, 'a way to create a workflow (header "New" button or command-menu action)').toBeVisible({ timeout: 5_000 });
    await createAction.click();
  }
  await settle(page, 2500);
  // Creating opens the record in the side panel, which intercepts clicks on the canvas; open the
  // newest workflow's full page instead.
  const latest = await gql(page.request, 'FindManyWorkflows', 'query FindManyWorkflows { workflows(orderBy: [{ createdAt: DescNullsLast }], first: 1) { edges { node { id } } } }');
  const workflowId = latest.data?.workflows?.edges?.[0]?.node?.id;
  expect(workflowId, `newest workflow id: ${JSON.stringify(latest)}`).toBeTruthy();
  await page.goto(`/object/workflow/${workflowId}`);
  await settle(page, 2500);
  await shot('workflow-editor');
  await expect(page.getByText(/trigger/i).first(), 'workflow editor shows a trigger node').toBeVisible();

  await page.getByText(/Add a Trigger|Trigger/i).first().click();
  await settle(page, 1000);
  await page.getByText(/Launch manually|Manual/i).first().click();
  await settle(page, 1500);
  await shot('manual-trigger');

  // Add a trivial action so the workflow has something to run.
  await page.getByRole('button', { name: 'Close side panel' }).click().catch(() => undefined);
  await settle(page, 800);
  const plus = page.getByRole('button', { name: 'Add a step' }).first();
  await expect(plus, 'canvas "Add a step" button').toBeVisible({ timeout: 5_000 });
  // React Flow marks the node subtree aria-disabled; a real mouse click still reaches the button.
  await clickCell(page, plus);
  await settle(page, 800);
  await shot('step-picker');
  await page.getByText(/^Create Record$/i).first().click();
  await settle(page, 1500);
  // Person needs a name; the step form autosaves through UpdateWorkflowVersionStep.
  // Each editor is the first textbox after its field label ("First Name" / "Last Name").
  for (const [label, value] of [['First Name', 'E2E Workflow'], ['Last Name', 'Person']] as const) {
    await clickCell(page, page.locator(`xpath=//*[normalize-space(text())="${label}"]/following::*[@role="textbox"][1]`).first());
    await page.keyboard.type(value);
    await settle(page, 600);
  }
  await settle(page, 1500);
  await shot('action-added');

  // Test runs the draft; Activate publishes it.
  const testButton = page.getByRole('button', { name: /^Test( workflow)?$/i }).first();
  await expect(testButton, 'Test button in the editor').toBeVisible();
  await testButton.click();
  await settle(page, 4000);
  await shot('after-test-run');
  await expect(page.getByText('Invalid Configuration'), 'run panel renders the run (no invalid-state error)').toHaveCount(0);
  const activate = page.getByRole('button', { name: /^Activate( workflow)?$/i }).first();
  if (await activate.isVisible().catch(() => false)) {
    await activate.click();
    await settle(page, 2500);
    await shot('after-activate');
  }
  // The queue consumer executes the run: it must reach COMPLETED with the record step's output.
  let last: any = null;
  await expect.poll(async () => {
    const runs = await gql(page.request, 'FindManyWorkflowRuns', 'query FindManyWorkflowRuns { workflowRuns { totalCount edges { node { id status state } } } }');
    last = runs.data?.workflowRuns?.edges?.map((edge: any) => edge.node) ?? [];
    return last.map((run: any) => run.status);
  }, { message: 'test run reaches COMPLETED', timeout: 45_000, intervals: [1_000, 2_000, 3_000] }).toContain('COMPLETED');
  const run = last.find((candidate: any) => candidate.status === 'COMPLETED');
  const step = Object.entries(run.state.stepInfos).find(([id]) => id !== 'trigger')?.[1] as any;
  expect(step, `step info: ${JSON.stringify(run.state)}`).toMatchObject({ status: 'SUCCESS', result: { created: true, objectType: 'person' } });
  const people = await gql(page.request, 'FindManyPeople', 'query FindManyPeople($filter: PersonFilterInput) { people(filter: $filter) { edges { node { id name { firstName lastName } } } } }', { filter: { id: { eq: step.result.id } } });
  expect(people.data?.people?.edges?.[0]?.node?.name, 'the run created the person').toMatchObject({ firstName: 'E2E Workflow', lastName: 'Person' });
  console.log(`workflow run ${run.id} ${run.status} step ${JSON.stringify(step)}`);
});
