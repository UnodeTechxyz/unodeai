import { expect, it, vi } from 'vitest';
import { promptTemplateHash } from '../roles/PromptTemplateState';
import { agent, installActivatedExtension, pumpWhile, replies, requests, scripts, textOf } from './support/activatedHarness';

const host = await vi.hoisted(async () => (await import('./support/activatedVscode')).createActivatedHost());
vi.mock('vscode', async () => (await import('./support/activatedVscode')).activatedVscodeModule(host));
vi.setConfig({ testTimeout: 30_000 });

const pm = agent('pm', 'pm', 'PM', 'pm-model');
// Recreate the previously shipped template before saving the team's startup roster.
pm.systemPrompt = pm.systemPrompt.split('Never end a turn with empty output.')[0] + 'Never end a turn with empty output.';
const customPrompt = `${pm.systemPrompt}\nUse my team's report format.`;
const customPm = { ...agent('pm', 'custom-pm', 'Custom PM', 'custom-pm-model'), systemPrompt: customPrompt };
const solo = agent('solo', 'solo', 'Solo', 'solo-model');

let screen: Parameters<Parameters<typeof installActivatedExtension>[1]>[0]['screen'];
installActivatedExtension(host, ready => { screen = ready.screen; }, { agents: [pm, customPm, solo] });

it('delivers the review closing instruction from a saved PM default and preserves edited role text', async () => {
  expect(promptTemplateHash(pm.systemPrompt)).toBe('80c754a0bbae05d98897ed02d9809999d443cdac46f0f2ede00e99bd27c1c5e0');
  for (const member of [pm, customPm, solo]) {
    scripts.set(member.model, () => ({ text: `Hello from ${member.name}.` }));
    await screen.select(member.id);
    await screen.send('Hello.');
    await pumpWhile(() => !replies(member.id).includes(`Hello from ${member.name}.`), screen.pump);
  }

  const promptFor = (model: string) => requests.find(request => request.model === model)!.messages
    .filter(message => message.role === 'system').map(message => textOf(message.content)).join('\n');
  const english = 'The PM judged that a Reviewer check was not needed.';
  const pmPrompt = promptFor(pm.model);
  expect(pmPrompt).toContain(english);
  expect(pmPrompt).toContain('PM 判断不需要 Reviewer 审查。');
  expect(pmPrompt).toContain("in the user's language");
  expect(pmPrompt).toContain('Omit that line for plain answers, work without file changes, or when the user asked to skip review.');
  expect(pmPrompt).toContain('If a review started and failed or returned no result, report that instead.');
  expect(promptFor(customPm.model)).toContain(customPrompt);
  expect(promptFor(customPm.model)).not.toContain(english);
  expect(promptFor(solo.model)).not.toContain(english);
});
