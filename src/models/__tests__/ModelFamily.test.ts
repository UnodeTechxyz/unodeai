import { describe, expect, it } from 'vitest';
import { latestFamilyModel, newerFamilyModel } from '../ModelFamily';
import roam from '../pricingCatalogs/roam.json';
import unode from '../pricingCatalogs/unode.json';

const models = (ids: string[]) => ids.map(id => ({ id }));

describe('model families', () => {
  it.each([
    [roam, 'claude-opus-5-5', 'claude-opus-5-6'],
    [unode, 'claude-opus-5-5', undefined],
    [unode, 'gpt-5.6-terra', 'gpt-6.1-terra'],
    [unode, 'gpt-5.6-sol', 'gpt-6.2-sol'],
    [roam, 'deepseek-v4-pro', undefined],
    [unode, 'deepseek-v4-flash', 'deepseek-v4.1-flash'],
    [unode, 'gemini-3.5-flash', 'gemini-3.8-flash'],
    [unode, 'gemini-3.1-flash-lite', undefined],
    [unode, 'claude-sonnet-5', 'claude-sonnet-5-5'],
  ] as const)('uses catalog evidence for %s %s', (catalog, current, expected) => {
    expect(newerFamilyModel(current, models(catalog.models.map(entry => entry.modelId)))?.id).toBe(expected);
  });

  it('compares numeric components and retains advertised spelling', () => {
    expect(newerFamilyModel('deepseek-v4.9-flash', models(['deepseek-v4.9-flash', 'deepseek/deepseek-v4.10-flash']))?.id)
      .toBe('deepseek/deepseek-v4.10-flash');
    expect(newerFamilyModel('anthropic/claude-opus-5.5', models(['anthropic/claude-opus-5.6']))?.id)
      .toBe('anthropic/claude-opus-5.6');
  });

  it('excludes other tiers, dates, previews and non-text models', () => {
    const offered = models(['gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6.9-terra-preview', 'gpt-7-terra-batch', 'gpt-8-terra-20261222',
      'gpt-9-terra-tts', 'gpt-10-terra-lite', 'gpt-11-terra-image', 'custom/gpt-12-terra']);
    expect(newerFamilyModel('gpt-5.6-terra', [...offered, { id: 'gpt-6.1-terra', writesText: false }])).toBeUndefined();
    expect(newerFamilyModel('claude-opus-5-5', models(['claude-opus-5-6-20261222', 'claude-sonnet-6-1']))).toBeUndefined();
    expect(newerFamilyModel('opus', models(['claude-opus-5-6']))).toBeUndefined();
  });

  it('finds an offered family even when it predates the example', () => {
    expect(latestFamilyModel('deepseek-v5-flash', models(['deepseek-v4.1-pro', 'deepseek-v3-flash', 'deepseek-v4-flash']))?.id)
      .toBe('deepseek-v4-flash');
  });
});
