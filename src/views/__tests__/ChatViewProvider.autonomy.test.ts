import { afterEach, describe, expect, it, vi } from 'vitest';
vi.mock('vscode', () => ({}));
import { ChatAgent, ChatViewDeps, ChatViewProvider } from '../ChatViewProvider';
import { bootWebviewScript, type WebviewElement } from './support/webviewBoot';
import { policyFixture } from '../../settings/__tests__/effectivePolicyFixtures';

// v0.9.100 (the Owner, 2026-10-30): Autonomy is one menu in the chat input with three positions. Each item's
// explanation is shown only inside the open menu; the header, the agent picker and the composer show none.
const menu: NonNullable<ChatAgent['autonomyMenu']> = {
  selected: 'workspace',
  items: [
    { mode: 'workspace', label: 'Approve for me', description: 'Asks before file edits. Host file tools use workspace, granted and task scope.' },
    { mode: 'review', label: 'Ask for approval', description: 'Host file tools use workspace, granted and task scope; mediated writes use review.' },
    { mode: 'full-access', label: 'Full access', description: 'Host file tools can reach files your OS account permits.' },
  ],
};
const selected: ChatAgent = { id: 'selected', name: 'Selected', role: 'developer', backend: 'claude', autonomyMenu: menu };
const active: ChatViewProvider[] = [];
afterEach(() => active.splice(0).forEach(provider => provider.dispose()));

function fixture(agent: ChatAgent = selected, setAutonomy = vi.fn(async (_id: string, _choice: string) => {}), container?: 'workbench') {
  const store = new Map<string, unknown>();
  const agents = [
    ...Array.from({ length: 3 }, (_, index) => ({ ...selected, id: `irrelevant-${index}`, name: `Other ${index}` })), agent,
  ];
  const deps: ChatViewDeps = {
    listAgents: () => agents, send: vi.fn(), interject: vi.fn(), interrupt: vi.fn(), onReply: () => () => {},
    getApprovals: () => ({ command: 'none', write: 'ask' }), setApproval: vi.fn(), setAutonomy, onModeChange: vi.fn(),
    state: { get: <T>(key: string) => store.get(key) as T | undefined,
      update: async (key: string, value: unknown) => { store.set(key, value); } } as never,
  } as ChatViewDeps;
  const provider = new ChatViewProvider({} as never, deps);
  active.push(provider);
  provider.selectAgent(agent.id);
  let receive: ((msg: unknown) => void) | undefined;
  const view = { visible: true, show: vi.fn(),
    onDidChangeVisibility: () => ({ dispose() {} }), onDidDispose: () => ({ dispose() {} }),
    webview: { cspSource: 'test:', html: '', options: {}, postMessage: vi.fn(),
      onDidReceiveMessage: (listener: (msg: unknown) => void) => { receive = listener; return { dispose() {} }; } } };
  provider.resolveWebviewView(view as never);
  const html = container ? (provider as any).getHtml({ cspSource: 'test:' }, container) as string : view.webview.html;
  const boot = bootWebviewScript(html, { focusModel: {} });
  return { deps, provider, view, html, boot, receive: (msg: unknown) => receive!(msg) };
}

const items = (boot: ReturnType<typeof bootWebviewScript>) => boot.elements.get('autonomyMenu')!.children as unknown as WebviewElement[];
const positions = (boot: ReturnType<typeof bootWebviewScript>) => items(boot).filter(item => item.getAttribute('role') === 'menuitemradio');
const key = (k: string) => ({ key: k, preventDefault: vi.fn() });

it('renders mode titles and accessible descriptions for session actions', () => {
  const { html } = fixture(selected, undefined, 'workbench');
  expect(html).toMatch(/id="planMode"[^>]*title="Reads and proposes\. Changes nothing\."/);
  expect(html).toMatch(/id="actMode"[^>]*title="Can edit files and run commands\."/);
  expect(html).toMatch(/id="autonomyButton"[^>]*title="What the agent may do without asking\."/);
  expect(html).toContain('aria-describedby="newModelConversationHelp"');
  expect(html).toContain('id="newModelConversationHelp">Agent forgets; your chat stays.');
  expect(html).toContain('aria-describedby="compressChatViewHelp"');
  expect(html).toContain('id="compressChatViewHelp">Denser display. Chat unchanged.');
});

describe('the chat input Autonomy menu (v0.9.100)', () => {
  it('shows the selected item’s limit names and accessible details without changing the choice', () => {
    const limits = [
      { name: 'commands off', detail: 'UnodeAi commands are off.' },
      { name: 'Folder Access', detail: 'Folder Access limits this agent to the folders you granted.' },
    ];
    const agent = { ...selected, effectivePolicy: policyFixture(), autonomyMenu: {
      ...menu, limits,
    } };
    const { boot, deps } = fixture(agent);
    const rendered = items(boot);
    const [, description, summary, details] = rendered[0].children as unknown as WebviewElement[];
    expect(description.textContent).toBe(menu.items[0].description);
    expect(summary.textContent).toBe('Limited by: commands off, Folder Access. ');
    const [icon] = summary.children as unknown as WebviewElement[];
    expect(icon.getAttribute('aria-hidden')).toBe('true');
    expect(details.textContent).toBe('UnodeAi commands are off.\nFolder Access limits this agent to the folders you granted.\nFull details: Security.');
    expect(rendered[0].getAttribute('aria-describedby')).toBe([description.id, summary.id, details.id].join(' '));
    expect(rendered[1].children).toHaveLength(2);
    expect(boot.elements.get('autonomyMenu')!.hidden).toBe(true);
    expect(deps.setAutonomy).not.toHaveBeenCalled(); expect(deps.setApproval).not.toHaveBeenCalled();
  });

  it('keeps the limit summary visible while showing descriptions on hover or focus', () => {
    const { html } = fixture();
    expect(html).toMatch(/\.autonomy-item-desc\s*\{\s*display:\s*none\s*;/);
    expect(html).toMatch(/\.autonomy-menu button:hover \.autonomy-item-desc,\s*\.autonomy-menu button:focus \.autonomy-item-desc\s*\{\s*display:\s*block\s*;/);
    expect(html).toMatch(/\.autonomy-item-limits\s*\{\s*display:\s*block\s*;/);
  });

  // Field: from Ask for approval, Approve for me could not be chosen with the mouse. The press moved focus, the
  // focused item closed its explanation, and the bottom-anchored menu moved the item out from under the pointer.
  it('a press on an item leaves focus where it is, so nothing moves before the click lands', () => {
    const { boot } = fixture();
    for (const item of items(boot)) {
      const press = { preventDefault: vi.fn() };
      boot.dispatchElementEvent(item, 'mousedown', press);
      expect(press.preventDefault).toHaveBeenCalledTimes(1);
    }
  });

  for (const container of [undefined, 'workbench'] as const) {
    it(`shows only the selected position, with three described items, on the ${container ?? 'sidebar'} surface`, () => {
      const { boot, html } = fixture(selected, undefined, container);
      const button = boot.elements.get('autonomyButton')!;
      expect(button.textContent).toBe('Approve for me');
      expect(button.disabled).toBe(false);
      expect(button.getAttribute('aria-label')).toBe('Autonomy: Approve for me');
      expect(boot.elements.get('autonomyMenu')!.hidden).toBe(true);
      const rendered = positions(boot);
      expect(rendered.map(item => (item.children as unknown as WebviewElement[])[0].textContent))
        .toEqual(['Approve for me', 'Ask for approval', 'Full access']);
      expect(rendered.map(item => item.getAttribute('role'))).toEqual(['menuitemradio', 'menuitemradio', 'menuitemradio']);
      expect(rendered.map(item => item.getAttribute('aria-checked'))).toEqual(['true', 'false', 'false']);
      rendered.forEach((item, index) => {
        const description = (item.children as unknown as WebviewElement[])[1];
        expect(description.textContent).toBe(menu.items[index].description);
        expect(item.getAttribute('aria-describedby')).toBe(description.id);
      });
      // Nowhere else: no header line, no "Effective", no Custom label, no picker suffix.
      expect(html).not.toMatch(/sessionAutonomy|autonomySummary|autonomyDetail|Use User default|Effective: /);
      expect(boot.elements.get('agent')!.children.length).toBeGreaterThan(0);
      for (const option of boot.elements.get('agent')!.children as unknown as WebviewElement[]) {
        expect(option.textContent).not.toContain(' · ');
      }
    });
  }

  it('opens on click, chooses with a click, closes and sends only that choice for the selected agent', async () => {
    const { deps, boot, receive } = fixture();
    const button = boot.elements.get('autonomyButton')!;
    boot.dispatchElementEvent(button, 'click');
    expect(boot.elements.get('autonomyMenu')!.hidden).toBe(false);
    expect(button.getAttribute('aria-expanded')).toBe('true');
    expect(boot.activeElement()).toBe(items(boot)[0]);
    boot.dispatchElementEvent(items(boot)[2], 'click');
    expect(boot.elements.get('autonomyMenu')!.hidden).toBe(true);
    expect(boot.activeElement()).toBe(button);
    const sent = boot.postedMessages.filter((msg: any) => msg.command === 'setAutonomy');
    expect(sent).toEqual([{ command: 'setAutonomy', agentId: 'selected', choice: 'full-access' }]);
    receive(sent[0]);
    await Promise.resolve();
    expect(deps.setAutonomy).toHaveBeenCalledWith('selected', 'full-access');
    expect(deps.send).not.toHaveBeenCalled();
    expect(deps.interrupt).not.toHaveBeenCalled();
    expect(deps.setApproval).not.toHaveBeenCalled();
  });

  it('works from the keyboard: arrows move, Enter chooses, Escape closes and returns focus', () => {
    const { boot } = fixture();
    const button = boot.elements.get('autonomyButton')!;
    const menuElement = boot.elements.get('autonomyMenu')!;
    boot.dispatchElementEvent(button, 'keydown', key('ArrowDown'));
    expect(menuElement.hidden).toBe(false);
    expect(boot.activeElement()).toBe(items(boot)[0]);
    boot.dispatchElementEvent(menuElement, 'keydown', key('ArrowDown'));
    expect(boot.activeElement()).toBe(items(boot)[1]);
    boot.dispatchElementEvent(menuElement, 'keydown', key('ArrowUp'));
    boot.dispatchElementEvent(menuElement, 'keydown', key('ArrowUp'));
    expect(boot.activeElement()).toBe(items(boot)[3]);
    boot.dispatchElementEvent(menuElement, 'keydown', key('ArrowUp'));
    expect(boot.activeElement()).toBe(items(boot)[2]);
    boot.dispatchElementEvent(menuElement, 'keydown', key('Escape'));
    expect(menuElement.hidden).toBe(true);
    expect(boot.activeElement()).toBe(button);
    expect(boot.postedMessages.some((msg: any) => msg.command === 'setAutonomy')).toBe(false);
    boot.dispatchElementEvent(button, 'keydown', key('ArrowDown'));
    boot.dispatchElementEvent(menuElement, 'keydown', key('ArrowDown'));
    boot.dispatchElementEvent(menuElement, 'keydown', key('Enter'));
    expect(boot.postedMessages.filter((msg: any) => msg.command === 'setAutonomy'))
      .toEqual([{ command: 'setAutonomy', agentId: 'selected', choice: 'review' }]);
    expect(menuElement.hidden).toBe(true);
  });

  it('opens the command reviewer settings from the final keyboard item', () => {
    const { boot } = fixture();
    const button = boot.elements.get('autonomyButton')!;
    const menuElement = boot.elements.get('autonomyMenu')!;
    boot.dispatchElementEvent(button, 'keydown', key('ArrowDown'));
    boot.dispatchElementEvent(menuElement, 'keydown', key('End'));
    const reviewer = items(boot).at(-1)!;
    expect(boot.activeElement()).toBe(reviewer);
    expect(reviewer.getAttribute('role')).toBe('menuitem');
    expect(reviewer.textContent).toBe('AI that checks commands');
    boot.dispatchElementEvent(menuElement, 'keydown', key('Enter'));
    expect(boot.postedMessages).toContainEqual({ command: 'pickApprovalReviewer', page: expect.any(String) });
    expect(boot.postedMessages.some((msg: any) => msg.command === 'setAutonomy')).toBe(false);
    expect(menuElement.hidden).toBe(true);
  });

  it.each(['sidebar', 'workbench'] as const)('posts no autonomy choice when a refused item is clicked or pressed with Enter in %s', container => {
    const { boot } = fixture({ ...selected, autonomyMenu: {
      ...menu, items: menu.items.map(item => item.mode === 'full-access' ? { ...item, refused: true } : item),
    } }, undefined, container === 'workbench' ? container : undefined);
    const button = boot.elements.get('autonomyButton')!;
    const menuElement = boot.elements.get('autonomyMenu')!;
    boot.dispatchElementEvent(button, 'click');
    const refused = items(boot)[2];
    expect(refused.getAttribute('aria-disabled')).toBe('true');
    boot.dispatchElementEvent(refused, 'click');
    expect(boot.postedMessages.filter((msg: any) => msg.command === 'setAutonomy')).toEqual([]);
    expect(menuElement.hidden).toBe(false);
    boot.dispatchElementEvent(menuElement, 'keydown', key('End'));
    boot.dispatchElementEvent(menuElement, 'keydown', key('ArrowUp'));
    expect(boot.activeElement()).toBe(refused);
    boot.dispatchElementEvent(menuElement, 'keydown', key('Enter'));
    expect(boot.postedMessages.filter((msg: any) => msg.command === 'setAutonomy')).toEqual([]);
    expect(menuElement.hidden).toBe(false);
    boot.dispatchElementEvent(menuElement, 'keydown', key('Home'));
    boot.dispatchElementEvent(menuElement, 'keydown', key('Enter'));
    expect(boot.postedMessages.filter((msg: any) => msg.command === 'setAutonomy'))
      .toEqual([{ command: 'setAutonomy', agentId: 'selected', choice: 'workspace' }]);
  });

  it('is disabled with no menu for the selection, and refuses stale or malformed choices on the host', () => {
    const { boot } = fixture({ ...selected, autonomyMenu: undefined });
    expect(boot.elements.get('autonomyButton')!.disabled).toBe(true);
    boot.dispatchElementEvent(boot.elements.get('autonomyButton')!, 'click');
    expect(boot.elements.get('autonomyMenu')!.hidden).toBe(true);
    const { deps, receive } = fixture();
    receive({ command: 'setAutonomy', agentId: 'irrelevant-2', choice: 'full-access' });
    receive({ command: 'setAutonomy', agentId: 'unknown', choice: 'full-access' });
    receive({ command: 'setAutonomy', agentId: 'selected', choice: 'administrator' });
    receive({ command: 'setAutonomy', agentId: 'selected', choice: 'full-access', trusted: true });
    expect(deps.setAutonomy).not.toHaveBeenCalled();
  });

  it('shows the host-resolved native Codex position, never a lower one', () => {
    const codexMenu = { ...menu, selected: 'full-access' as const, items: menu.items.map(item => item.mode === 'full-access'
      ? { ...item, description: "Codex's own saved setting: Full access. No sandbox and no approval prompts. " + item.description } : item) };
    const { boot } = fixture({ ...selected, backend: 'codex', codexPermissionProfile: 'full-access', autonomyMenu: codexMenu });
    expect(boot.elements.get('autonomyButton')!.textContent).toBe('Full access');
    expect(positions(boot).map(item => item.getAttribute('aria-checked'))).toEqual(['false', 'false', 'true']);
    expect((items(boot)[2].children as unknown as WebviewElement[])[1].textContent).toContain('No sandbox and no approval prompts.');
    expect(boot.elements.get('codexPermissionControl')!.hidden).toBe(true);
  });

  it('shares the actual Plan mode with the host and adds no Autonomy text for it', () => {
    const { provider, receive, deps, view } = fixture();
    expect(provider.getAgentMode('selected')).toBe('act');
    receive({ command: 'setMode', agentId: 'selected', mode: 'plan' });
    expect(provider.getAgentMode('selected')).toBe('plan');
    expect(deps.onModeChange).toHaveBeenCalledWith('selected', 'plan');
    const latest = view.webview.postMessage.mock.calls.at(-1)?.[0];
    expect(latest).toMatchObject({ command: expect.stringMatching(/^transcript(?:Snapshot|Delta)$/), state: { mode: 'plan' } });
    const html = (provider as any).getHtml({ cspSource: 'test:' }, 'workbench') as string;
    expect(html).not.toContain('Plan — read only');
    expect(deps.send).not.toHaveBeenCalled();
  });
});
