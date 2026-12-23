import { expect, it } from 'vitest';
import { curatedTextModels, textModelProblem } from '../CuratedTextModels';

it('picks the latest available reviewed candidate in each family and keeps recommendation order', () => {
  const ids = ['claude-sonnet-5', 'deepseek-v4-flash', 'claude-haiku-5-5', 'claude-opus-5-5', 'deepseek-v4.1-flash',
    'claude-sonnet-5-5', 'claude-sonnet-900', 'deepseek-v4.2-flash'];
  const availableModels = ids.map(id => ({ id })).concat(Array.from({ length: 150 }, (_, index) => ({ id: `other-${index}` })));
  expect(curatedTextModels('unode', { staticModels: [], availableModels }).map(model => model.modelId))
    .toEqual(['deepseek-v4.1-flash', 'claude-haiku-5-5', 'claude-sonnet-5-5']);
});

it('curates Terra only when available and leaves flagship models available as manual IDs', () => {
  const chosen = { connectionId: 'openai', modelId: 'gpt-5.6-terra' };
  const staticModels = ['gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna'].map(id => ({ id }));
  expect(curatedTextModels('openai', { staticModels }).map(model => model.modelId)).toEqual(['gpt-5.6-luna', 'gpt-5.6-terra']);
  const catalog = { staticModels, availableModels: [{ id: 'gpt-5.6-luna' }, { id: 'gpt-5.6-sol' }] };
  expect(curatedTextModels('openai', catalog).map(model => model.modelId)).toEqual(['gpt-5.6-luna']);
  expect(textModelProblem(chosen, catalog)).toBe('unavailable');
  expect(textModelProblem({ ...chosen, modelId: 'gpt-5.6-sol' }, catalog)).toBeUndefined();
  expect(textModelProblem({ ...chosen, modelId: 'manual-text-model' }, catalog)).toBeUndefined();
});

it('requires verified text output for named custom gateway recommendations', () => {
  const id = 'custom:my-gateway';
  const availableModels = [
    { id: 'gpt-5.6-luna' }, { id: 'openai/gpt-5.6-luna', writesText: true },
    { id: 'claude-haiku-5-5', writesText: true }, { id: 'gemini-3.8-flash', writesText: false },
    { id: 'google/gemini-3.5-flash', writesText: true }, { id: 'claude-sonnet-5-5', writesText: true },
  ];
  const catalog = { staticModels: [], availableModels };
  expect(curatedTextModels(id, catalog).map(model => model.modelId))
    .toEqual(['openai/gpt-5.6-luna', 'google/gemini-3.5-flash', 'claude-haiku-5-5']);
  expect(textModelProblem({ connectionId: id, modelId: 'gemini-3.8-flash' }, catalog)).toBe('non-text');
});
