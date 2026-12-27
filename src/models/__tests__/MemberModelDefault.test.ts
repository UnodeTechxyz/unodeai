import { describe, expect, it } from 'vitest';
import { memberModelUpdate, modelOriginAfterSave } from '../MemberModelDefault';

describe('member model origin', () => {
  it('pins an explicitly entered model, including when it matches the default', () => {
    expect(modelOriginAfterSave(undefined, 'gpt-5.6-terra', true, true)).toBe('chosen');
    expect(modelOriginAfterSave(undefined, 'gpt-5.6-terra', false, true)).toBe('default');
    expect(modelOriginAfterSave({ model: 'gpt-5.6-terra' }, 'gpt-5.6-terra', false, true)).toBeUndefined();
    expect(modelOriginAfterSave({ model: 'gpt-5.6-terra', modelOrigin: 'default' }, 'gpt-6.1-terra', false, true)).toBe('chosen');
  });

  it('offers a legacy or chosen member an upgrade that a default member takes', () => {
    const model = { id: 'gpt-6.1-terra' };
    expect(memberModelUpdate({ model: 'gpt-5.6-terra', modelOrigin: 'chosen' }, [model])).toEqual({ kind: 'offer', model });
    expect(memberModelUpdate({ model: 'gpt-5.6-terra' }, [model])).toEqual({ kind: 'offer', model });
    expect(memberModelUpdate({ model: 'gpt-5.6-terra', modelOrigin: 'default' }, [model])).toEqual({ kind: 'update', model });
    expect(memberModelUpdate({ model: 'sonnet' }, [{ id: 'claude-sonnet-5-6' }])).toBeUndefined();
  });
});
