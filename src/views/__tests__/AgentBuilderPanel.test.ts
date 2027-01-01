import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { MemberAddResult } from '../MemberInstructionsAction';

const vscodeMock = vi.hoisted(() => {
  const panels: any[] = [];
  return {
    ViewColumn: { One: 1 },
    panels,
    window: {
      createWebviewPanel: vi.fn(() => {
        const webview: any = {
          cspSource: 'test:',
          html: '',
          postMessage: vi.fn(),
          onDidReceiveMessage: vi.fn((handler: (message: unknown) => unknown) => {
            webview.messageHandler = handler;
            return { dispose: vi.fn() };
          }),
        };
        const panel: any = {
          webview,
          title: '',
          visible: true,
          dispose: vi.fn(),
          reveal: vi.fn(),
          onDidDispose: vi.fn(() => ({ dispose: vi.fn() })),
          onDidChangeViewState: vi.fn(() => ({ dispose: vi.fn() })),
        };
        panels.push(panel);
        return panel;
      }),
      showErrorMessage: vi.fn(),
      showInformationMessage: vi.fn(),
      showWarningMessage: vi.fn(),
    },
  };
});

describe('Agent Builder save bar', () => {
  const render = () => renderAgentBuilderHtml({ cspSource: 'test:' } as never, view);
  const click = (page: ReturnType<typeof bootWebviewScript>, selector: string, match: object = {}) => {
    for (const listener of page.listeners.click ?? []) {
      listener({ target: { closest: (candidate: string) => candidate === selector ? match : null } });
    }
  };

  it('puts one Cancel and one filled Save beside the title in both modes', () => {
    const newHtml = render();
    const editHtml = renderAgentBuilderHtml({ cspSource: 'test:' } as never, {
      ...view, mode: 'edit',
      agent: { id: 'a', name: 'Review <team>', role: 'senior-dev', roleLabel: 'Developer', providerId: 'roam',
        model: 'test-model', systemPrompt: 'Review it.', skillIds: [], playbooks: [], mcpServers: [] },
    });
    for (const html of [newHtml, editHtml]) {
      const header = html.match(/<header class="topbar"[\s\S]*?<\/header>/)?.[0];
      expect(header).toMatch(/<h1>[\s\S]*?data-command="cancel"[\s\S]*?class="btn primary"[^>]*id="saveButton"/);
      expect(html.match(/data-command="cancel"/g)).toHaveLength(1);
      expect(html.match(/id="saveButton"/g)).toHaveLength(1);
    }
    expect(newHtml).toContain('Build an Agent');
    expect(editHtml).toContain('Edit Agent');
    expect(editHtml).toContain('Review &lt;team&gt;');
  });

  it('keeps the tools notice and save alert together above the form', () => {
    const header = render().match(/<header class="topbar"[\s\S]*?<\/header>/)?.[0];
    expect(header).toMatch(/id="toolWidening" role="status"/);
    expect(header).toMatch(/id="saveProblem" role="alert"/);
  });

  it('uses a wrapping theme-colored sticky bar with space for keyboard focus', () => {
    const html = render();
    expect(html).toMatch(/\.topbar\s*\{[^}]*position: sticky;[^}]*top: 0;[^}]*z-index: \d+;[^}]*background: var\(--vscode-editor-background\);[^}]*border-bottom:/);
    expect(html).toMatch(/\.topbar-row\s*\{[^}]*flex-wrap: wrap/);
    expect(html).toMatch(/\.topbar h1\s*\{[^}]*text-overflow: ellipsis/);
    expect(html).toMatch(/scroll-padding-top:.*--save-bar-height/);
    expect(html).toMatch(/\.btn:focus-visible\s*\{[^}]*--vscode-focusBorder/);
  });

  it('shows unsaved changes through the once-per-form dirty event and keeps Cancel wired', () => {
    expect(render()).toMatch(/id="unsavedChanges" role="status" hidden>Unsaved changes/);
    const page = bootWebviewScript(render());
    for (const listener of page.listeners.input ?? []) listener({ target: { id: 'name' } });
    for (const listener of page.listeners.input ?? []) listener({ target: { id: 'name' } });
    expect(page.elements.get('unsavedChanges')?.hidden).toBe(false);
    expect(page.postedMessages.filter((message) => (message as { command?: string }).command === 'formDirty')).toHaveLength(1);
    click(page, 'button[data-command]', { dataset: { command: 'cancel' } });
    expect(page.postedMessages.at(-1)).toEqual({ command: 'cancel' });
  });

  it.each([['Win32', 'ctrlKey', 'Ctrl+S'], ['MacIntel', 'metaKey', 'Cmd+S']])(
    'saves from the focused %s webview once per key press and leaves other shortcuts alone',
    (platform, modifier, label) => {
      const page = bootWebviewScript(render(), { window: { navigator: { platform } } });
      const button = page.elements.get('saveButton')!;
      expect(button.title).toBe('Save (' + label + ')');
      button.click = () => click(page, '#saveButton');
      const key = (extra: object) => {
        const preventDefault = vi.fn();
        for (const listener of page.listeners.keydown ?? []) {
          listener({ target: button, key: 's', [modifier]: true, preventDefault, stopPropagation() {}, ...extra });
        }
        return preventDefault;
      };
      click(page, '#saveButton');
      const save = page.postedMessages.at(-1);
      expect(save).toMatchObject({ command: 'save' });
      expect(key({})).toHaveBeenCalledOnce();
      expect(key({ repeat: true })).toHaveBeenCalledOnce();
      expect(key({ shiftKey: true })).not.toHaveBeenCalled();
      expect(key({ altKey: true })).not.toHaveBeenCalled();
      expect(key({ defaultPrevented: true })).not.toHaveBeenCalled();
      expect(key({ key: 'p' })).not.toHaveBeenCalled();
      expect(page.postedMessages.filter((message) => (message as { command?: string }).command === 'save')).toEqual([save, save]);
    },
  );

  it('uses the inline alert and still focuses the media selection on local validation failure', () => {
    const page = bootWebviewScript(renderAgentBuilderHtml({ cspSource: 'test:' } as never, {
      ...view, mediaModelsAvailable: true,
    }), { focusModel: {}, initialValues: { media_imageGeneration: 'specified' } });
    click(page, '#saveButton');
    const field = page.elements.get('media_imageGeneration')!;
    field.scrollIntoView = vi.fn();
    click(page, '#saveButton');
    expect(page.elements.get('saveProblem')?.textContent).toContain('Choose a connection and model.');
    expect(page.activeElement()).toBe(field);
    expect(field.scrollIntoView).toHaveBeenCalledWith({ block: 'start' });
    expect(page.postedMessages).not.toContainEqual(expect.objectContaining({ command: 'save' }));
  });

  it('reports host validation and refusals in the bar, with field focus only for validation', async () => {
    AgentBuilderPanel.current = undefined;
    vscodeMock.panels.length = 0;
    const save = vi.fn().mockResolvedValue({ ok: false, message: 'Keep current settings.' });
    AgentBuilderPanel.createOrShow({} as never, {
      getViewModel: async () => view, listModels: () => [], save, pickIcon: async () => undefined,
      pickFolderAccessFolder: async () => undefined, resolveFolderAccessIssues: () => [],
      openSkillLibrary() {}, addMcpServer() {},
    });
    try {
      await vi.waitFor(() => expect(vscodeMock.panels[0]?.webview.html).toContain('id="saveButton"'), { timeout: 10_000 });
      const panel = vscodeMock.panels[0];
      const page = bootWebviewScript(panel.webview.html, { focusModel: {}, initialValues: {
        name: 'Reviewer', role: 'senior-dev', provider: 'roam', model: 'test-model', systemPrompt: '',
      } });
      click(page, '#saveButton');
      const field = page.elements.get('systemPrompt')!;
      field.scrollIntoView = vi.fn();
      const submit = async () => {
        click(page, '#saveButton');
        await panel.webview.messageHandler(page.postedMessages.at(-1));
        const message = panel.webview.postMessage.mock.calls.at(-1)?.[0];
        for (const listener of page.listeners.message ?? []) listener({ data: message });
        return page.elements.get('saveProblem')?.textContent;
      };
      expect(await submit()).toContain('System prompt');
      expect(save).not.toHaveBeenCalled();
      expect(page.activeElement()).toBe(field);
      expect(field.scrollIntoView).toHaveBeenCalledWith({ block: 'start' });

      field.value = 'Review it.';
      const button = page.elements.get('saveButton')!;
      (button.focus as () => void)();
      expect(await submit()).toContain('Keep current settings.');
      expect(save).toHaveBeenCalledOnce();
      expect(page.activeElement()).toBe(button);
      expect(panel.dispose).not.toHaveBeenCalled();
    } finally {
      AgentBuilderPanel.current = undefined;
    }
  });
});

vi.mock('vscode', () => vscodeMock);

import {
  canSelectPlaybook,
  describeAgentBuilderSaveProblem,
  parseAgentBuilderSavePayload,
  renderAgentBuilderHtml,
  nativeImageStatusText,
  nativeImageSwitchControl,
  nativeImageSwitchText,
  selectVisibleSkills,
  AgentBuilderPanel,
  AgentBuilderViewModel,
  agentBuilderModelOption,
  type AgentBuilderModelOption,
  commandNarrowingCeiling,
} from '../AgentBuilderPanel';
import { CODEX_REFRESH_MESSAGES } from '../../host/CodexModelRefresh';
import { CommandPolicy } from '../../backend/CommandPolicy';
import { byDisplayName } from '../displayOrder';
import { bootWebviewScript } from './support/webviewBoot';

it('renders Builder hover descriptions and updates both media select hints', () => {
  const html = renderAgentBuilderHtml({ cspSource: 'test:' } as never, { ...view, mediaModelsAvailable: true });
  for (const title of [
    'Where requests go and who bills you.', 'After two failed turns in a row.',
    'How much chat the model holds. Blank = model default.', 'Higher = more reasoning.', 'Leave on Auto.',
    'Model tier when Smart Mode is on.', 'How-to guides the agent can follow.',
    'Extra tools this agent may use.', 'Folders. Read = view; Read+Write = edit.',
  ]) expect(html).toContain(`title="${title}"`);
  const page = bootWebviewScript(html);
  for (const feature of ['imageGeneration', 'transcription']) {
    const id = 'media_' + feature;
    expect(html).toContain(`id="${id}" title="Use Settings &gt; Providers &gt; Defaults."`);
    expect(html).toContain(`id="${id}_hint">Use Settings &gt; Providers &gt; Defaults.</p>`);
    const select = { id, value: 'off', title: '', closest: () => null, matches: () => false };
    for (const listener of page.listeners.change) listener({ target: select });
    const hint = page.elements.get(id + '_hint');
    expect(hint).toMatchObject({ textContent: "This agent can't use it.", hidden: false });
    expect(select.title).toBe(hint?.textContent);
  }
});

const view: AgentBuilderViewModel = {
  mode: 'new',
  roles: [{
    id: 'senior-dev',
    name: 'Senior Developer',
    role: 'senior-dev',
    systemPrompt: 'Write production code.',
    skillIds: ['code-generation', 'testing'],
    playbookIds: ['root-cause-analysis', 'commit-message-quality'],
    providerId: 'roam',
    model: 'deepseek-v4-pro',
  }, {
    id: 'reviewer',
    name: 'Reviewer',
    role: 'reviewer',
    systemPrompt: 'Review independently.',
    skillIds: ['code-review'],
    playbookIds: ['pr-review-checklist', 'diff-risk-triage'],
    providerId: 'roam',
    model: 'deepseek-v4-pro',
  }],
  providers: [{
    id: 'roam',
    connectionId: 'roam',
    name: 'Roam',
    baseUrl: 'https://www.unodetech.xyz/v1',
    models: [{ id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro', price: '$0.12/$0.24 per 1M' }],
    runtimeLabel: 'OpenAI-compatible',
    billingLabel: 'Your Roam connection',
    privacySummary: 'Prompts and included workspace content go to Roam.',
    capabilitySummary: 'Plan available; Act available; commands unode-mediated.',
  }],
  capabilities: [{
    id: 'code-generation',
    name: 'Code Generation',
    description: 'Write code',
    category: 'development',
  }, {
    id: 'testing',
    name: 'Testing',
    description: 'Write tests',
    category: 'development',
  }],
  mcpServers: [{
    id: 'github',
    name: 'GitHub',
    transport: 'stdio',
    connected: false,
    requiresApproval: true,
  }],
  catalog: {
    agents: [],
    mcp: [],
    skills: [{
      id: 'code-generation',
      name: 'Implementation Playbook',
      summary: 'Builds features carefully',
      category: 'development',
      capabilities: ['read', 'write'],
      body: '# Implement',
    }, {
      id: 'code-review',
      name: 'Review Playbook',
      summary: 'Checks changes for regressions',
      category: 'development',
      capabilities: ['read'],
      body: '# Review',
    }, {
      id: 'accessibility-audit',
      name: 'Accessibility Audit',
      summary: 'Checks labels and keyboard flow',
      category: 'design',
      capabilities: ['read', 'write', 'search'],
    }, {
      id: 'ci-pipeline-review',
      name: 'CI Pipeline Review',
      summary: 'Reviews release automation',
      category: 'infrastructure',
      capabilities: ['read', 'execute'],
    }],
  },
  skillLibraryUrl: 'https://github.com/UnodeTechxyz/unode-skills',
};

/**
 * What a first-time user is asked to read before they can create one agent.
 *
 * The page carried eleven panels, every one already at a working default. Five of them are decisions that
 * are genuinely the user's; the other four are settings that exist for the case where the default is wrong,
 * and they were spending a new user's attention on questions they did not have to answer.
 *
 * Pinned as a test because "which of these is advanced" is exactly the judgement that erodes: the next
 * person adding a panel has to decide where it goes, and this list is where that decision is recorded.
 */
describe('the builder opens on the decisions that are the user\'s', () => {
  const html = () => renderAgentBuilderHtml({ cspSource: 'vscode-resource:' } as never, view);

  function mainColumn(): string {
    const source = html();
    return source.slice(source.indexOf('<main class="main">'), source.indexOf('<aside class="side">'));
  }

  it('keeps common choices visible and gives each section its own closed advanced fold', () => {
    const main = mainColumn();
    expect(main.match(/<details class="section-advanced"/g)).toHaveLength(7);
    for (const id of ['identityAdvanced', 'modelAdvanced', 'skillFullList', 'toolFullList',
                       'folderAccessAdvanced', 'commandAccessAdvanced', 'mcpAdvanced']) {
      expect(main).toContain(`id="${id}"`);
    }
    expect(main).toContain('Icon and colour — usually left at the role default');
    expect(main).toContain('Routing, sampling and tier — usually left at connection defaults');
    expect(main).toContain('Usually inherits the global policy');
    expect(main).not.toMatch(/<details[^>]+\sopen(?:\s|>)/);
  });

  // Every field stays in the DOM, so the save handler — which reads them by id — is untouched by the move.
  it('keeps every advanced field addressable, because the save collects them by id', () => {
    const main = mainColumn();
    for (const id of ['mp_temperature', 'mp_max_tokens', 'mp_reasoning_effort', 'mp_context_window',
                      'mp_tier', 'folderAccessRows', 'commandNarrowingList', 'mcpChecks']) {
      expect(main, id).toContain(`id="${id}"`);
    }
  });

  it('reports actionable notices on closed summaries without opening disclosures until Save needs a field', () => {
    const source = html();
    for (const id of ['modelAdvancedSummary', 'folderAccessAdvancedSummary', 'mcpAdvancedSummary']) {
      expect(source).toContain(`id="${id}" role="status" hidden`);
    }
    expect(source).not.toContain('MutationObserver');
    const outsideSaveValidation = source.replace(/function showSaveProblem\([\s\S]*?\n    \}/, '');
    expect(outsideSaveValidation).not.toMatch(/\.open\s*=\s*true/);
  });

  describe('actionable advanced badges', () => {
    function page(provider = 'codex', values: Record<string, string> = {}, folderPath?: string, validation = false,
      tuning?: { temperature: number; explicit?: true }) {
      const api = { ...view.providers[0], mcpAvailable: true, folderAccessAvailable: true };
      const cli = { ...api, toolProtocolAvailable: false, smartModeAvailable: false };
      const folderInput = { value: folderPath ?? '', dataset: { folderPath: '1' } };
      const mcp = {
        checked: values.mcp === 'selected', dataset: { mcpId: 'github' }, disabled: false,
        closest: (selector: string): unknown => selector === '[data-mcp-id]' ? mcp : null,
      };
      const boot = bootWebviewScript(renderAgentBuilderHtml({ cspSource: 'test:' } as never, {
        ...view,
        providers: [api, { ...cli, id: 'codex' }, { ...cli, id: 'anthropic' },
          { ...cli, id: 'limited-cli', mcpAvailable: false },
          { ...api, id: 'limited', folderAccessAvailable: false }],
        mode: 'edit',
        agent: {
          id: 'a1', name: 'Agent', role: 'senior-dev', providerId: provider,
          model: 'model', systemPrompt: 'Instructions', skillIds: [], playbooks: [],
          ...(tuning && { roleKey: 'senior-dev', modelParams: { temperature: tuning.temperature }, temperatureExplicit: tuning.explicit }),
          folderAccess: folderPath === undefined ? [] : [{ path: folderPath, permission: 'read' }],
          folderAccessIssues: validation ? [{ kind: 'missing', path: 'src', message: 'Folder does not exist: src' }] : [],
        },
      }), {
        initialValues: { provider, ...(tuning && { mp_temperature: String(tuning.temperature) }), ...values },
        document: { querySelectorAll: selector => {
          if (selector === '[data-mcp-id]') return [mcp];
          if (selector === '[data-mcp-id]:checked') return mcp.checked ? [mcp] : [];
          if (selector === '[data-folder-path]') return folderPath === undefined ? [] : [folderInput];
          return [];
        } },
      });
      const fire = (type: string, target: unknown) => {
        for (const listener of boot.listeners[type] ?? []) listener({ target });
      };
      const edit = (id: string, value: string, type = 'change') => {
        const el = boot.elements.get(id)!;
        Object.assign(el, { id, value, matches: () => false });
        boot.dispatchElementEvent(el, type, { target: el });
        fire(type, el);
      };
      const badge = (section: string) => boot.elements.get(section + 'AdvancedSummary')!;
      return { boot, edit, fire, badge, mcp, folderInput };
    }

    it.each(['codex', 'anthropic'])('hides all badges for an untouched %s CLI agent, leaving capability notices', provider => {
      const { boot, badge } = page(provider);
      for (const section of ['model', 'mcp', 'folderAccess']) {
        expect(badge(section)).toMatchObject({ hidden: true, textContent: '' });
      }
      expect(boot.elements.get('modelParamCapabilityNotice')!.textContent).toContain('Other model parameters are saved for API connections.');
      expect(boot.elements.get('smartModeCapabilityNotice')!.textContent).toBe('This connection does not use UnodeAi Smart Mode tiers.');
      expect(boot.elements.get('mcpCapabilityNotice')!.textContent).toBe('MCP grants are available on this connection.');
    });

    it.each(['codex', 'anthropic'])('distinguishes a seeded temperature from the same chosen value on %s', provider => {
      const seeded = page(provider, {}, undefined, false, { temperature: 0.2 });
      expect(seeded.badge('model').hidden).toBe(true);
      const explicit = page(provider, {}, undefined, false, { temperature: 0.2, explicit: true });
      expect(explicit.badge('model').textContent).toBe('⚠ Temperature not used by this connection');
      seeded.edit('mp_temperature', '0.2', 'input');
      expect(seeded.badge('model').textContent).toBe('⚠ Temperature not used by this connection');
      seeded.edit('provider', 'roam');
      expect(seeded.badge('model').hidden).toBe(true);
    });

    it('names unused sampling fields, recomputes on input and connection changes, and preserves disclosure state', () => {
      const { boot, edit, badge } = page('codex');
      const disclosure = { open: false } as any;
      boot.elements.set('modelAdvanced', disclosure);
      edit('mp_temperature', '0', 'input');
      expect(badge('model')).toMatchObject({ hidden: false, textContent: '⚠ Temperature not used by this connection' });
      edit('mp_top_p', '0.5');
      expect(badge('model').textContent).toBe('⚠ Temperature, Top P not used by this connection');
      expect(disclosure.open).toBe(false);
      disclosure.open = true;
      edit('provider', 'roam');
      expect(badge('model').hidden).toBe(true);
      edit('provider', 'codex');
      expect(badge('model').hidden).toBe(false);
      edit('mp_temperature', '', 'input');
      edit('mp_top_p', '', 'input');
      expect(badge('model')).toMatchObject({ hidden: true, textContent: '' });
      expect(disclosure.open).toBe(true);
    });

    it('counts a selected tier but not the inherit value or Reasoning Effort', () => {
      const { edit, badge } = page('anthropic', { mp_reasoning_effort: 'high' });
      expect(badge('model').hidden).toBe(true);
      edit('mp_tier', 'standard');
      expect(badge('model').textContent).toBe('⚠ Smart Mode tier not used by this connection');
      edit('mp_tier', '');
      expect(badge('model').hidden).toBe(true);
    });

    it('counts selected MCP servers only when unavailable, including checkbox changes', () => {
      const { boot, edit, badge, fire, mcp } = page('limited-cli', { mcp: 'selected' });
      expect(boot.elements.get('mcpCapabilityNotice')!.textContent).toContain('MCP grants are unavailable');
      expect(badge('mcp').textContent).toBe('⚠ MCP servers not used by this connection');
      mcp.checked = false;
      fire('change', mcp);
      expect(badge('mcp').hidden).toBe(true);
      mcp.checked = true;
      fire('change', mcp);
      expect(badge('mcp').hidden).toBe(false);
      edit('provider', 'roam');
      expect(badge('mcp').hidden).toBe(true);
      edit('provider', 'codex');
      expect(badge('mcp').hidden).toBe(true);
      edit('provider', 'anthropic');
      expect(badge('mcp').hidden).toBe(true);
    });

    it('counts the Codex read caveat with a nonblank grant, not an absent grant', () => {
      expect(page('codex').badge('folderAccess')).toMatchObject({ hidden: true, textContent: '' });
      const { boot, badge, edit } = page('codex', {}, 'src');
      expect(badge('folderAccess')).toMatchObject({ hidden: false, textContent: '⚠ Check Folder Access' });
      expect(boot.elements.get('folderAccessIssues')!.children).toEqual([
        expect.objectContaining({ textContent: 'Codex read-only sandbox does not confine reads to these folders: it can read any file your user account can read, and context may be sent to OpenAI.' }),
      ]);
      edit('provider', 'anthropic');
      expect(badge('folderAccess').hidden).toBe(true);
      edit('provider', 'codex');
      expect(badge('folderAccess').textContent).toBe('⚠ Check Folder Access');
    });

    it('counts a nonblank folder grant on a folder-unavailable connection, not an absent grant', () => {
      expect(page('limited').badge('folderAccess').hidden).toBe(true);
      const { badge, folderInput, fire } = page('limited', {}, 'src');
      expect(badge('folderAccess').textContent).toBe('⚠ Folder grants not used by this connection');
      folderInput.value = '   ';
      fire('input', folderInput);
      expect(badge('folderAccess').hidden).toBe(true);
    });

    it('keeps actual folder validation problems actionable, including a blank row on Codex', () => {
      const blank = page('codex', {}, '');
      expect(blank.badge('folderAccess').textContent).toBe('⚠ Check Folder Access');
      const invalid = page('roam', {}, 'src', true);
      expect(invalid.badge('folderAccess').textContent).toBe('⚠ Check Folder Access');
      expect(invalid.boot.elements.get('folderAccessIssues')!.children).toEqual([
        expect.objectContaining({ textContent: 'Folder does not exist: src' }),
      ]);
    });

    it('hides badges for supported API settings and summarizes several unused fields briefly', () => {
      const { badge, edit } = page('roam', {
        mp_temperature: '0.5', mp_top_p: '0.9', mp_stream: 'disabled', mp_tier: 'premium', mcp: 'selected',
      }, 'src');
      for (const section of ['model', 'mcp', 'folderAccess']) expect(badge(section).hidden).toBe(true);
      edit('provider', 'codex');
      expect(badge('model').textContent).toBe('⚠ 4 settings not used by this connection');
      expect(badge('folderAccess').textContent).toBe('⚠ Check Folder Access');
    });
  });

  it('keeps the common model choices above the model fold and filters the context override by connection', () => {
    const main = mainColumn();
    const source = html();
    const fold = main.indexOf('id="modelAdvanced"');
    expect(main.indexOf('id="model"')).toBeLessThan(fold);
    expect(main.indexOf('id="mp_context_window"')).toBeLessThan(fold);
    expect(main.indexOf('id="mp_reasoning_effort"')).toBeLessThan(fold);
    expect(main).toContain('data-model-connection="context-window"');
    expect(source).toContain('contextWindowAvailable');
    expect(source).toContain('moveModelRoutingControls');
  });

  it('keeps selected skills and tools out of the folded full lists, and hoists search matches without opening them', () => {
    const source = html();
    for (const id of ['selectedSkillGrid', 'skillSearchMatches', 'selectedCapabilityChecks', 'selectedPlaybooksEmpty', 'selectedToolsEmpty']) {
      expect(source).toContain(`id="${id}"`);
    }
    expect(source).toContain('selectedGrid.appendChild(card)');
    expect(source).toContain('searchMatches.appendChild(card)');
    expect(source).toContain('syncCapabilityCards()');
    expect(source).not.toMatch(/skillFullList\.open|toolFullList\.open/);
  });

  it('keeps selected MCP grants visible outside the folded full server list', () => {
    const granted = renderAgentBuilderHtml({ cspSource: 'vscode-resource:' } as never, {
      ...view,
      mode: 'edit',
      agent: {
        id: 'a1', name: 'Granted Agent', role: 'senior-dev', roleKey: 'senior-dev', providerId: 'roam',
        model: 'deepseek-v4-pro', systemPrompt: 'Use the approved server.', skillIds: [], playbooks: [],
        mcpServers: ['github'],
      },
    });
    const fold = granted.indexOf('id="mcpAdvanced"');
    const selectedRow = granted.indexOf('data-mcp-id="github" checked');
    expect(granted).toContain('id="selectedMcpChecks"');
    expect(granted).toContain('Selected MCP servers (1)');
    expect(selectedRow).toBeGreaterThan(0);
    expect(selectedRow).toBeLessThan(fold);
    const mcpSection = granted.slice(granted.indexOf('id="mcpGrantsSection"'), granted.indexOf('<aside class="side">'));
    expect(mcpSection).not.toContain('usually left at connection default');

    const empty = html();
    expect(empty).toContain('Selected MCP servers (none)');
    expect(empty).toContain('No MCP servers granted yet. Open All MCP servers to add one.');
    expect(empty).toContain('syncMcpCards()');
  });

  it('opening All playbooks clears filters and reveals unmatched cards without changing selections', () => {
    const cards = ['root-cause-analysis', 'word', 'powerpoint'].map(id => ({
      dataset: { skillId: id, search: id, category: 'office', roles: 'senior-dev', name: id, index: '0' },
      hidden: false, classList: { toggle: vi.fn() }, box: { checked: false, disabled: false },
      querySelector() { return this.box; },
    }));
    const boot = bootWebviewScript(renderAgentBuilderHtml({ cspSource: 'test:' } as never, {
      ...view, mode: 'edit', agent: { id: 'a1', name: 'Writer', role: 'senior-dev', roleKey: 'senior-dev', providerId: 'roam',
        model: 'deepseek-v4-pro', systemPrompt: 'Write.', skillIds: [], playbooks: ['root-cause-analysis'], mcpServers: [] },
    }), {
      document: { querySelectorAll: selector => selector === '[data-skill-id]' ? cards : [] },
    });
    const element = (id: string) => boot.elements.get(id)!;
    element('skillSearch').value = 'word'; element('categoryFilter').value = 'office'; element('roleFilter').value = 'senior-dev';
    boot.dispatchElementEvent(element('skillSearch'), 'input');
    expect(cards[2].hidden).toBe(true); expect(cards[0].box.checked).toBe(true);
    element('skillFullList').open = true;
    boot.dispatchElementEvent(element('skillFullList'), 'toggle');
    for (const id of ['skillSearch', 'categoryFilter', 'roleFilter']) expect(element(id).value).toBe('');
    expect(cards.every(card => !card.hidden)).toBe(true);
    expect(cards.map(card => card.box.checked)).toEqual([true, false, false]);
    expect(element('skillSearchMatches').hidden).toBe(true);
  });

  it('describes bundled helper source and compiled actions separately in Builder help', () => {
    const source = renderAgentBuilderHtml({ cspSource: 'test:' } as never, view);
    expect(source).toContain('Bundled Playbooks can include source scripts and licensed resources');
    expect(source).toContain('loading them does not run those scripts');
    expect(source).toContain('remote catalogs cannot register executable handlers');
    expect(source).not.toContain('Skill folders and remote catalogs cannot supply code');
  });
});

describe('renderAgentBuilderHtml', () => {
  it('sorts both role lists A-Z while keeping their fixed choices at the edges', () => {
    const roles = [
      { ...view.roles[0], id: 'zebra', name: 'Zebra' },
      { ...view.roles[0], id: 'agent-10', name: 'Agent 10' },
      { ...view.roles[0], id: 'alpha', name: 'alpha' },
      { ...view.roles[0], id: 'agent-9', name: 'Agent 9' },
    ];
    const html = renderAgentBuilderHtml({ cspSource: 'vscode-resource:' } as never, { ...view, roles });
    const optionLabels = (id: string) => {
      const body = html.match(new RegExp(`<select id="${id}"[^>]*>([\\s\\S]*?)</select>`))?.[1] ?? '';
      return [...body.matchAll(/<option[^>]*>([^<]*)<\/option>/g)].map((match) => match[1]);
    };
    const expected = roles.map((role) => role.name).sort(byDisplayName);
    const roleLabels = optionLabels('role');
    const filterLabels = optionLabels('roleFilter');

    expect(roleLabels[0]).toContain('Select a role');
    expect(roleLabels.slice(1, -1)).toEqual(expected);
    expect(roleLabels.at(-1)).toBe('Custom role');
    expect(filterLabels).toEqual(['All roles', ...expected]);
    expect(roles.map((role) => role.name)).toEqual(['Zebra', 'Agent 10', 'alpha', 'Agent 9']);
  });

  it('renders the required builder sections and message hooks', () => {
    const html = renderAgentBuilderHtml({ cspSource: 'vscode-resource:' } as never, view);

    expect(html).toContain('Identity');
    expect(html).toContain('Model');
    expect(html).toContain('Instructions');
    expect(html).toContain('Skill Playbooks');
    expect(html).toContain('Tools');
    expect(html).toContain('Folder Access');
    expect(html).toContain('MCP Grants');
    expect(html).toContain('Backup model');
    expect(html).toContain('Tool calling method');
    expect(html).toContain('Connection / Pay through');
    expect(html).toContain('id="connectionDetails"');
    expect(html).toContain('data-icon="$(robot)"');
    expect(html).toContain('id="iconPreview"');
    expect(html).toContain('data-command="agentBuilderPickIcon"');
    expect(html).toContain("command === 'iconPicked'");
    expect(html).toContain('data-command="browseSkillLibrary"');
    expect(html).toContain('data-command="addMcpServer"');
    expect(html).toContain("command: 'pickFolderAccessFolder'");
    expect(html).toContain("command === 'folderAccessFolderPicked'");
    expect(html).toContain("command: 'validateFolderAccess'");
    expect(html).toContain("command === 'folderAccessIssues'");
    expect(html).toContain("command: 'listModels'");
    expect(html).toContain("command: 'formDirty'");
    expect(html).toContain('document.addEventListener(\'input\', markFormDirty)');
    expect(html).toContain('data-playbook-id="code-generation"');
  });

  it('uses an explicit model listbox that opens unfiltered and filters only after typing', () => {
    const html = renderAgentBuilderHtml({ cspSource: 'vscode-resource:' } as never, view);
    expect(html).toContain('id="modelOptions" class="model-options" role="listbox"');
    expect(html).toContain('data-open-model-picker="model"');
    expect(html).not.toContain('list="modelOptions"');
    expect(html).not.toContain('<datalist');
    expect(html).toContain("input.addEventListener('focus', () => renderModelPicker(inputId, true))");
    expect(html).toContain("renderModelPicker('model', false)");
    expect(html).toContain("models.length + ' models · ' + modelSourceSummary(models)");
  });

  it('offers explicit Codex account-model loading when only the bundled default exists', () => {
    const html = renderAgentBuilderHtml({ cspSource: 'vscode-resource:' } as never, {
      ...view,
      defaultProviderId: 'codex',
      providers: [{
        ...view.providers[0],
        id: 'codex', connectionId: 'codex-cli', name: 'OpenAI Codex CLI',
        models: [agentBuilderModelOption({ id: 'codex-cli-default', name: 'Codex default', source: 'static' })],
        modelLoadAction: 'codex-cli',
      }],
    });
    expect(html).toContain('id="loadCodexModels"');
    expect(html).toContain('Load models from Codex');
    expect(html).toContain('Account models load from Codex.');
    expect(html).toContain("command: 'loadModels', providerId");
    expect(html).toContain("msg.command === 'modelsLoaded'");
    expect(html).toContain("msg.command === 'modelLoadFailed'");
  });

  it('keeps an explicit refresh available with cached Codex account models, without loading automatically', () => {
    const html = renderAgentBuilderHtml({ cspSource: 'vscode-resource:' } as never, {
      ...view,
      defaultProviderId: 'codex',
      providers: [{
        ...view.providers[0], id: 'codex', connectionId: 'codex-cli', name: 'Codex CLI',
        models: [agentBuilderModelOption({ id: 'gpt-6-sol', name: 'GPT-6-Sol', source: 'account' })],
        modelLoadAction: 'codex-cli',
      }],
    });
    const boot = bootWebviewScript(html);
    const provider = boot.elements.get('provider')!;
    provider.id = 'provider';
    provider.value = 'codex';
    for (const listener of boot.listeners.change ?? []) listener({ target: provider });
    for (const listener of boot.listeners.message ?? []) listener({ data: {
      command: 'models', providerId: 'codex',
      models: [agentBuilderModelOption({ id: 'gpt-6-sol', name: 'GPT-6-Sol', source: 'account' })],
    } });
    const button = boot.elements.get('loadCodexModels')!;
    expect(button.hidden).toBe(false);
    expect(button.disabled).toBe(false);
    expect(button.textContent).toBe('Refresh models from Codex');
    expect(boot.postedMessages).not.toContainEqual({ command: 'loadModels', providerId: 'codex' });
    for (const listener of boot.listeners.click ?? []) {
      listener({ target: { closest: (selector: string) => selector === '#loadCodexModels' ? button : null } });
    }
    expect(boot.postedMessages).toContainEqual({ command: 'loadModels', providerId: 'codex', roleKey: '' });
    expect(button.disabled).toBe(true);
  });

  it('keeps model catalogs and connection facts scoped to the selected connection', () => {
    const html = renderAgentBuilderHtml({ cspSource: 'vscode-resource:' } as never, {
      ...view,
      providers: [
        ...view.providers,
        {
          id: 'codex', connectionId: 'codex-cli', name: 'Codex Headless', models: [{ id: 'codex-cli-default', name: 'Codex default' }],
          runtimeLabel: 'Codex Headless', billingLabel: 'Your OpenAI account',
          privacySummary: 'Prompts and included workspace content go through the logged-in Codex CLI.',
          availability: 'coming-soon',
          availabilityMessage: 'Codex Headless is coming soon and is not available in this release.',
          allowedModelParamKeys: ['reasoning_effort'],
          skillsAvailable: false,
          playbooksAvailable: false,
          folderAccessAvailable: false,
          toolProtocolAvailable: false,
          smartModeAvailable: false,
          mcpAvailable: false,
          capabilitySummary: 'Plan available; Act unavailable; commands unavailable.',
        },
      ],
      defaultProviderId: 'codex',
    });

    expect(html).toContain('<option value="codex" selected disabled>Codex Headless — Coming soon</option>');
    expect(html).toContain('modelCatalog.get(provider?.id)');
    expect(html).toContain("vscode.postMessage({ command: 'listModels', providerId, baseUrl: provider.baseUrl, allowRemote, roleKey: byId('role').value })");
    expect(html).toContain('Your OpenAI account');
    expect(html).toContain('syncModelParamControls(provider)');
    expect(html).toContain('data-model-param="temperature"');
    expect(html).toContain('Other model parameters are saved for API connections.');
    expect(html).toContain('Choose a connection that supports them to keep these selections.');
    // Field feedback: the Load models button went unnoticed below Context window. It belongs directly under
    // the model dropdown it explains, before the Backup model field.
    const modelDropdown = html.indexOf('id="modelOptions"');
    const loadButton = html.indexOf('id="loadCodexModels"');
    const backupModel = html.indexOf('for="fallbackModel"');
    expect(modelDropdown).toBeGreaterThan(-1);
    expect(loadButton).toBeGreaterThan(modelDropdown);
    expect(loadButton).toBeLessThan(backupModel);
    expect(html).not.toContain('selectedSkills.delete(');
    expect(html).not.toContain('selectedMcp.clear()');
    expect(html).toContain('syncSkillPlaybookControls(provider)');
    expect(html).toContain('syncFolderAccessControls(provider)');
    expect(html).toContain('syncToolProtocolControl(provider)');
    expect(html).toContain('syncSmartModeControl(provider)');
    expect(html).toContain("provider.availability === 'coming-soon'");
    expect(html).not.toContain('claude login');
    expect(html).not.toContain('claude auth login');
  });

  it('a NEW agent opens on the provider chosen in Setup, not whichever is first in the list', () => {
    // Field report: set up with Roam (or any non-default provider), then build an agent — the Provider field
    // came back as something else. `unode.defaultProvider` was simply never read here; the builder took
    // view.providers[0]. Same class of bug as the one resolveDefaultProvider()'s comment warns about.
    const twoProviders = {
      ...view,
      defaultProviderId: 'openai',
      providers: [
        ...view.providers,   // 'roam' is first in the list…
        { id: 'openai', name: 'OpenAI', baseUrl: 'https://api.openai.com/v1', models: [{ id: 'gpt-5', name: 'GPT-5' }] },
      ],
    };
    const html = renderAgentBuilderHtml({ cspSource: 'vscode-resource:' } as never, twoProviders);

    // …but the user chose OpenAI, so that is what must be selected.
    expect(html).toContain('<option value="openai" selected>');
    expect(html).not.toContain('<option value="roam" selected>');
  });

  it('an EXISTING agent keeps its own provider, whatever the default is', () => {
    const html = renderAgentBuilderHtml({ cspSource: 'vscode-resource:' } as never, {
      ...view,
      mode: 'edit',
      defaultProviderId: 'openai',
      agent: {
        id: 'a1', name: 'Rev', role: 'reviewer', roleKey: 'reviewer', providerId: 'roam',
        model: 'deepseek-v4-pro', systemPrompt: 'x', skillIds: [], playbooks: [], mcpServers: [],
      },
    });
    expect(html).toContain('<option value="roam" selected>');   // the agent's own provider wins
  });

  it('a NEW agent opens blank: no role pre-picked, no Name, no Instructions', () => {
    // Pre-selecting the first role made the panel look configured when nothing had been chosen, and it meant
    // every role pick had to overwrite text that was already sitting in the box. Picking a role is what fills
    // the form in.
    const html = renderAgentBuilderHtml({ cspSource: 'vscode-resource:' } as never, view);
    expect(html).toContain('<option value="" selected>Select a role…</option>');
    expect(html).toContain('<input id="name" value="">');
    expect(html).toContain('<textarea id="systemPrompt"></textarea>');
    expect(html).not.toContain('<option value="senior-dev" selected>');
    // (the role templates are still embedded in the script — that is how picking a role fills the form in;
    //  what must not happen is one of them being pre-loaded into the textarea, asserted above.)
  });

  it('an EXISTING agent still opens on its own role and prompt', () => {
    const html = renderAgentBuilderHtml({ cspSource: 'vscode-resource:' } as never, {
      ...view,
      mode: 'edit',
      agent: {
        id: 'a1', name: 'Rev', role: 'reviewer', roleKey: 'reviewer', providerId: 'roam',
        model: 'deepseek-v4-pro', systemPrompt: 'My own words.', skillIds: [], playbooks: [], mcpServers: [],
      },
    });
    expect(html).not.toContain('Select a role…');
    expect(html).toContain('<option value="reviewer" selected>');
    expect(html).toContain('My own words.');
  });

  // v0.9.92 gave the shipped Architecture capability Run commands. A saved Architect keeps its tools on load, but a
  // save re-derives them from the ticked capabilities, so saving for any reason would widen it without a word.
  it('says what a save would add to a saved agent before the person saves', () => {
    const architect = {
      id: 'arch', name: 'System Architect', role: 'architect', roleKey: 'architect', providerId: 'roam',
      model: 'deepseek-v4-pro', systemPrompt: 'x', skillIds: ['architecture'], playbooks: [], mcpServers: [],
    };
    const htmlFor = (agent?: Record<string, unknown>) => renderAgentBuilderHtml({ cspSource: 'vscode-resource:' } as never, {
      ...view, ...(agent ? { mode: 'edit' as const, agent: agent as never } : {}),
    });
    const saved = htmlFor({ ...architect, savedTools: ['read', 'write', 'search', 'message'] });
    expect(saved).toContain('const savedTools = ["read","write","search","message"];');
    expect(saved).toContain('const initialSkillIds = new Set(["architecture"]);');
    expect(saved).toContain('<p class="advanced-notice" id="toolWidening" role="status" hidden></p>');
    // v0.9.102: the host hands the form the agent's own tool list only when the save carries that list through.
    expect(readFileSync(join(__dirname, '..', '..', 'extension.ts'), 'utf8'))
      .toContain('...(builderCarriesInstanceTools(agent) ? { savedTools: [...agent.allowedTools!] } : {}),');
    // A new agent, or a saved one without a list of its own, has nothing saved to compare with.
    expect(htmlFor()).toContain('const savedTools = null;');
    expect(htmlFor(architect)).toContain('const savedTools = null;');

    const notice = { hidden: true, textContent: '' };
    const run = (savedTools: string[] | null, boxes: Array<{ checked: boolean; tools: string; id?: string; name?: string }>,
      preference = '', html = saved) => {
      const source = html.match(/function syncToolWidening\(boxes\) \{[\s\S]*?\r?\n    \}\r?\n/)?.[0];
      expect(source).toBeTruthy();
      new Function('byId', 'savedTools', 'initialSkillIds', 'roles', 'providers', `${source}\nreturn syncToolWidening;`)(
        (id: string) => id === 'executePreference' ? { value: preference }
          : id === 'role' ? { value: 'architect' } : notice,
        savedTools, new Set(['architecture']), preference ? [{ id: 'architect', commandToolDefaults: { deniedTools: [] } }] : [], [])(
        boxes.map((box) => ({ checked: box.checked, dataset: {
          capabilityId: box.id ?? 'architecture', capabilityTools: box.tools, capabilityName: box.name ?? 'Testing',
        } })),
      );
      return { ...notice };
    };
    const architecture = 'read,write,search,execute,message';
    const held = ['read', 'write', 'search', 'message'];

    // A capability ticked in this save names what it adds.
    expect(run(held, [{ checked: true, tools: architecture, id: 'testing' }])).toEqual({
      hidden: false,
      textContent: 'Saving also lets this agent run commands. To prevent this, untick “Testing”.',
    });
    // The capability the agent already had adds nothing, even if its shipped tools grew since (G1): the save keeps the list.
    expect(run(held, [{ checked: true, tools: architecture }])).toEqual({ hidden: true, textContent: '' });
    // Unticked, already held, or nothing saved to compare with: the save adds nothing and says nothing.
    expect(run(held, [{ checked: false, tools: architecture, id: 'testing' }])).toEqual({ hidden: true, textContent: '' });
    expect(run([...held, 'execute'], [{ checked: true, tools: architecture, id: 'testing' }])).toEqual({ hidden: true, textContent: '' });
    expect(run(null, [{ checked: true, tools: architecture, id: 'testing' }])).toEqual({ hidden: true, textContent: '' });
    // A saved list that is empty is still the agent's own: a newly ticked capability names everything it adds.
    const documentation = { checked: true, tools: 'write', id: 'documentation', name: 'Documentation' };
    const testing = { checked: true, tools: 'write,execute', id: 'testing', name: 'Testing' };
    expect(run([], [documentation]).textContent)
      .toBe('Saving also lets this agent write files. To prevent this, untick “Documentation”.');
    expect(run(['execute'], [documentation, testing]).textContent)
      .toBe('Saving also lets this agent write files. To prevent this, untick “Documentation” and “Testing”.');
    expect(run([], [testing]).textContent)
      .toBe('Saving also lets this agent write files and run commands. To prevent this, untick “Testing”.');
    expect(run([], [documentation, testing]).textContent)
      .toBe('Saving also lets this agent write files and run commands. To prevent this, untick “Documentation” and “Testing”.');
    expect(run([], [documentation, { ...testing, checked: false }]).textContent)
      .toBe('Saving also lets this agent write files. To prevent this, untick “Documentation”.');
    expect(run([], [], 'template').textContent)
      .toBe('Saving also lets this agent run commands. To prevent this, set Run commands to Off.');
    expect(run([], [documentation], 'allow').textContent)
      .toBe('Saving also lets this agent write files and run commands. To prevent this, untick “Documentation” and set Run commands to Off.');
    const narrowed = renderAgentBuilderHtml({ cspSource: 'test:' } as never, {
      ...view, mode: 'edit', agent: architect,
      importedToolBlocks: {
        write: 'The team file keeps Write files off for this agent.',
        execute: 'The team file keeps Run commands off for this agent.',
        delegate: 'The team file keeps Delegate tasks off for this agent.',
        search: null,
      },
    });
    expect(run(['read'], [{ ...testing, tools: 'read,write,search,execute,delegate,message' }], '', narrowed)).toEqual({
      hidden: false,
      textContent: [
        'Saving also lets this agent send messages. To prevent this, untick “Testing”.',
        'The team file keeps Write files off for this agent.',
        'The team file keeps Run commands off for this agent.',
        'The team file keeps Delegate tasks off for this agent.',
      ].join('\n'),
    });
    expect(run(['read'], [documentation], '', narrowed)).toEqual({
      hidden: false, textContent: 'The team file keeps Write files off for this agent.',
    });
  });

  it('shows the permissions Documentation keeps after a team-file limit and preserves the normal copy', () => {
    const documentation = {
      id: 'documentation', name: 'Documentation', category: 'documentation', description: 'Write docs',
      requiredTools: ['read', 'write', 'search', 'message'],
    };
    const render = (importedToolBlocks?: Record<string, string>) =>
      renderAgentBuilderHtml({ cspSource: 'test:' } as never, {
        ...view, mode: 'edit', capabilities: [documentation],
        agent: { id: 'a', name: 'Generalist', role: 'generalist', providerId: 'roam',
          model: 'test-model', systemPrompt: '', skillIds: ['documentation'], playbooks: [], mcpServers: [] },
        importedToolBlocks,
      }).match(/<label class="check">\s*<input[^>]*data-capability-id="documentation"[\s\S]*?<\/label>/)?.[0];
    const keepOff = 'The team file keeps Write files off for this agent.';
    const normal = render();
    const narrowed = render({ write: keepOff });
    expect(normal).toContain('Resulting permissions: read files, write files, search, message</span>');
    expect(normal).not.toContain(keepOff);
    expect(narrowed).toMatch(/data-capability-id="documentation"[^>]* checked>/);
    expect(narrowed).toContain('Resulting permissions: read files, search, message</span>');
    expect(narrowed).toContain(keepOff);
  });

  it('never uses a blocking browser dialog — a VS Code webview stubs confirm/alert/prompt out', () => {
    // window.confirm() returned undefined in the real panel, which the role handler read as "cancelled" and
    // used to snap the dropdown back: the role could never be changed at all. Any blocking dialog is a dead
    // branch here; a user decision must go through the host (postMessage) or an in-panel control.
    const html = renderAgentBuilderHtml({ cspSource: 'vscode-resource:' } as never, view);
    const script = html.match(/<script nonce="[^"]*">([\s\S]*?)<\/script>/)?.[1] ?? '';
    const code = script.replace(/\/\/[^\n]*/g, ''); // strip line comments: the ban is on calls, not on prose
    expect(code).not.toMatch(/\bwindow\.(confirm|alert|prompt)\s*\(/);
    expect(code).not.toMatch(/(^|[^.\w])(confirm|alert)\s*\(/m);
  });

  it('a role change adopts the template and offers the replaced text back', () => {
    const html = renderAgentBuilderHtml({ cspSource: 'vscode-resource:' } as never, view);
    expect(html).toContain("if (event.target.id === 'role')");
    expect(html).toContain('syncRoleDefaults(true, Boolean(nextRole))');                 // the switch ALWAYS applies
    expect(html).toContain('roleTemplateAdopted');
    expect(html).toContain('syncTierDefaultLabel()');
    expect(html).toContain('syncToolProtocolAutoLabel()');
    expect(html).toContain("byId('systemPrompt').value = role.systemPrompt");            // instructions update
    expect(html).toContain('selectedModel = role.model');                                // model updates too
    expect(html).toContain('stashedPrompt = previousPrompt');                            // …and nothing is lost
    expect(html).toContain('id="roleSwitchRestore"');
  });

  it('includes a custom-role instructions-required hint (hidden for a non-custom default role)', () => {
    const html = renderAgentBuilderHtml({ cspSource: 'vscode-resource:' } as never, view);
    expect(html).toContain('id="instructionsReq"');
    expect(html).toMatch(/required for a custom role/i);
    // default role here is senior-dev → the hint starts hidden (JS reveals it when "Custom role" is picked)
    expect(html).toMatch(/id="instructionsReq"[^>]*hidden/);
  });

  it('renders resolved default labels while preserving blank option values', () => {
    const html = renderAgentBuilderHtml({ cspSource: 'vscode-resource:' } as never, {
      ...view,
      roles: view.roles.map((role) => ({ ...role, tier: role.id === 'reviewer' ? 'economy' : 'standard' })),
    });

    expect(html).toContain('<option value="" selected>medium (default)</option>');
    expect(html).toContain('<option value="" selected>Provider default</option>');
    expect(html).toContain('<option value="" selected>on (default)</option>');
    expect(html).toContain('Use role default — standard');
    expect(html).toContain('Auto — native for deepseek-v4-pro');
    expect(html).toContain('placeholder="0.7 (default)"');
    expect(html).toContain('placeholder="Provider default"');
    expect(html).toContain('placeholder="32768 (default)"');
    expect(html).toContain('placeholder="1048576"');
    expect(html).not.toContain('Default (medium)');
    expect(html).not.toContain('Auto (recommended)');
    expect(html).not.toContain('provider default (default)');
  });

  it('omits response format by default for new agents while preserving explicit text and JSON choices', () => {
    const html = renderAgentBuilderHtml({ cspSource: 'vscode-resource:' } as never, view);
    expect(html).toContain('<option value="" selected>Text (provider default)</option>');
    expect(html).toContain('<option value="text" >Text</option>');
    expect(html).toContain('JSON object (structured output)');
    expect(html).toContain('JSON object is for a downstream program consumer and may not combine with tools.');

    const base = {
      name: 'Dev',
      roleKey: 'senior-dev',
      providerId: 'roam',
      model: 'deepseek-v4-pro',
      systemPrompt: 'Write production code.',
      skillIds: [],
      playbooks: [],
      mcpServers: [],
    };
    expect(parseAgentBuilderSavePayload({
      ...base,
      modelParams: { response_format: '' },
    }, view)?.modelParams).toBeUndefined();
    expect(parseAgentBuilderSavePayload({
      ...base,
      modelParams: { response_format: 'text' },
    }, view)?.modelParams?.response_format).toEqual({ type: 'text' });
    expect(parseAgentBuilderSavePayload({
      ...base,
      modelParams: { response_format: 'json_object' },
    }, view)?.modelParams?.response_format).toEqual({ type: 'json_object' });
  });

  it('keeps an existing blank response format as the text-equivalent provider default', () => {
    const editView = {
      ...view,
      mode: 'edit' as const,
      agent: {
        id: 'a1', name: 'Dev', role: 'senior-dev', roleKey: 'senior-dev', providerId: 'roam',
        model: 'deepseek-v4-pro', systemPrompt: 'Write production code.', skillIds: [], playbooks: [], mcpServers: [],
      },
    };
    const html = renderAgentBuilderHtml({ cspSource: 'vscode-resource:' } as never, editView);
    expect(html).toContain('<option value="" selected>Text (provider default)</option>');
    expect(parseAgentBuilderSavePayload({
      name: 'Dev', roleKey: 'senior-dev', providerId: 'roam', model: 'deepseek-v4-pro', systemPrompt: 'Write production code.',
      skillIds: [], playbooks: [], mcpServers: [], modelParams: { response_format: '' },
    }, editView)?.modelParams).toBeUndefined();
  });

  it('names native as the auto tool-calling default and renders the known-leaker warning in the body', () => {
    const html = renderAgentBuilderHtml({ cspSource: 'vscode-resource:' } as never, {
      ...view,
      mode: 'edit',
      agent: {
        id: 'a1', name: 'Dev', role: 'senior-dev', roleKey: 'senior-dev', providerId: 'roam',
        model: 'kimi-k2.7-code', systemPrompt: 'Write production code.',
        skillIds: [], playbooks: [], mcpServers: [],
      },
    });

    const body = html.slice(html.indexOf('<body>'), html.indexOf('<script'));
    expect(body).toContain('Auto — native for kimi-k2.7-code');
    expect(body).toContain('the first tool use may visibly retry');
    expect(html).toContain('declaredProtocolProfileForModel(model)');

    const ordinary = renderAgentBuilderHtml({ cspSource: 'vscode-resource:' } as never, {
      ...view,
      mode: 'edit',
      agent: {
        id: 'a2', name: 'Dev', role: 'senior-dev', roleKey: 'senior-dev', providerId: 'roam',
        model: 'claude-opus-5', systemPrompt: 'Write production code.',
        skillIds: [], playbooks: [], mcpServers: [],
      },
    });
    const ordinaryBody = ordinary.slice(ordinary.indexOf('<body>'), ordinary.indexOf('<script'));
    expect(ordinaryBody).not.toContain('the first tool use may visibly retry');
  });

  it('renders edit mode without truncating a user-authored Playbooks heading', () => {
    const html = renderAgentBuilderHtml({ cspSource: 'vscode-resource:' } as never, {
      ...view,
      mode: 'edit',
      agent: {
        id: 'a1',
        name: 'Existing',
        role: 'senior-dev',
        roleLabel: 'senior-dev',
        providerId: 'roam',
        model: 'deepseek-v4-pro',
        fallbackModel: 'qwen-plus',
        toolProtocol: 'xml',
        systemPrompt: 'Base prompt\n\n## Playbooks\n### Old\nbody',
        skillIds: ['testing'],
        playbooks: ['code-review'],
        mcpServers: ['github'],
        folderAccess: [{ path: 'src', permission: 'readwrite' }],
        folderAccessIssues: [{ kind: 'missing', path: 'src', message: 'Folder does not exist: src' }],
      },
    });

    expect(html).toContain('Base prompt');
    expect(html).toContain('### Old');
    expect(html).toContain('data-playbook-id="code-review" checked');
    expect(html).toContain('const initialFallbackModel = "qwen-plus"');
    expect(html).toContain('<option value="xml" selected>XML</option>');
    expect(html).toContain('"path":"src"');
    expect(html).toContain('Folder does not exist: src');
  });

  it('shows prompt provenance, template-only diff, and explicit keep/reset/undo controls', () => {
    const html = renderAgentBuilderHtml({ cspSource: 'vscode-resource:' } as never, {
      ...view,
      mode: 'edit',
      agent: {
        id: 'a1', name: 'Existing', role: 'senior-dev', roleLabel: 'senior-dev',
        providerId: 'roam', model: 'deepseek-v4-pro', systemPrompt: 'My custom instructions.',
        skillIds: [], playbooks: [], mcpServers: [],
        promptTemplate: {
          state: 'custom-outdated',
          label: 'Customized (default has since changed)',
          detail: 'Your instructions are untouched.',
          showUpdateNotice: true,
          diff: '--- Default guidance when you customized\n+++ Current default guidance\n-old\n+new',
          canReset: true,
          canUndo: true,
        },
      },
    });

    expect(html).toContain('Customized (default has since changed)');
    expect(html).toContain('Show default guidance diff');
    expect(html).toContain('+new');
    expect(html).not.toContain('My custom instructions.\n+new');
    expect(html).toContain('data-prompt-template-action="dismiss"');
    expect(html).toContain('data-prompt-template-action="adopt"');
    expect(html).toContain('data-prompt-template-action="undo"');
    expect(html).toContain("command: 'promptTemplateAction'");
  });
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

describe('Codex model load outcome in the Agent Builder (v0.9.96)', () => {
  const account = (id: string) => agentBuilderModelOption({ id, name: id.toUpperCase(), source: 'account' });
  const bundled = agentBuilderModelOption({ id: 'codex-cli-default', name: 'Codex default', source: 'static' });
  const ACCOUNT_LABEL = 'Codex account (cached for this program; refresh to check)';
  const codexView = (models: AgentBuilderModelOption[]): AgentBuilderViewModel => ({
    ...view,
    defaultProviderId: 'codex',
    providers: [{ ...view.providers[0], id: 'codex', connectionId: 'codex-cli', name: 'Codex CLI', models, modelLoadAction: 'codex-cli' }],
  });
  const flush = async () => {
    for (let round = 0; round < 10; round += 1) await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
  };
  type Load = () => Promise<{ models: AgentBuilderModelOption[]; message: string }>;

  /** The real panel and its booted page, wired both ways. A replaced page HTML boots a new page before the next post. */
  async function builder(options: { listed: () => AgentBuilderModelOption[]; loadModels: Load }) {
    AgentBuilderPanel.current = undefined;
    vscodeMock.panels.length = 0;
    AgentBuilderPanel.createOrShow({} as never, {
      getViewModel: async () => codexView(options.listed()),
      listModels: async () => options.listed(),
      loadModels: () => options.loadModels(),
      save: async () => ({ ok: true, message: 'saved' }),
      pickIcon: async () => undefined,
      pickFolderAccessFolder: async () => undefined,
      resolveFolderAccessIssues: async () => [],
      openSkillLibrary: async () => {},
      addMcpServer: async () => {},
    });
    await vi.waitFor(() => expect(vscodeMock.panels[0]?.webview.html).toContain('id="loadCodexModels"'));
    const panel = vscodeMock.panels[0];
    const boot = (html: string) => {
      const page = { boot: bootWebviewScript(html), forwarded: 0 };
      // A real page shows the agent's connection from the rendered HTML; the fake elements need it set.
      const provider = page.boot.elements.get('provider')!;
      provider.id = 'provider';
      provider.value = 'codex';
      for (const listener of page.boot.listeners.change ?? []) listener({ target: provider });
      return page;
    };
    let rendered = panel.webview.html as string;
    let page = boot(rendered);
    let dropping = false;
    const rebuild = () => {
      if (panel.webview.html === rendered) return false;
      rendered = panel.webview.html;
      page = boot(rendered);
      return true;
    };
    const deliver = (message: unknown) => {
      for (const listener of page.boot.listeners.message ?? []) listener({ data: message });
    };
    panel.webview.postMessage.mockImplementation(async (message: unknown) => {
      if (dropping) return true;
      rebuild();
      deliver(message);
      return true;
    });
    return {
      deliver,
      rebuild,
      drop: (on: boolean) => { dropping = on; },
      rendered: () => rendered,
      /** Page posts reach the host. formDirty does not: the user only opened the builder. */
      pump: async () => {
        while (page.forwarded < page.boot.postedMessages.length) {
          const message = page.boot.postedMessages[page.forwarded++] as { command?: string };
          if (message.command !== 'formDirty') void panel.webview.messageHandler(message);
        }
        await flush();
      },
      /** An ordinary list request, as a connection switch or a price refresh sends it. */
      relist: () => {
        const provider = page.boot.elements.get('provider')!;
        for (const listener of page.boot.listeners.change ?? []) listener({ target: provider });
      },
      click: () => {
        const button = page.boot.elements.get('loadCodexModels')!;
        for (const listener of page.boot.listeners.click ?? []) {
          listener({ target: { closest: (selector: string) => selector === '#loadCodexModels' ? button : null } });
        }
      },
      status: () => page.boot.elements.get('modelStatus')!.textContent,
      button: () => page.boot.elements.get('loadCodexModels')! as unknown as { textContent: string; disabled: boolean },
      loadRequests: () => page.boot.postedMessages.filter((message) => (message as { command?: string }).command === 'loadModels').length,
    };
  }

  it('maps each model source to its display copy and keeps the source itself beside it', () => {
    expect(agentBuilderModelOption({ id: 'a', name: 'A', source: 'account' })).toEqual({ id: 'a', name: 'A', source: ACCOUNT_LABEL, sourceKind: 'account' });
    expect(agentBuilderModelOption({ id: 'b', source: 'static' }, '$1')).toEqual({ id: 'b', name: 'b', price: '$1', source: 'Bundled catalog', sourceKind: 'static' });
    expect(agentBuilderModelOption({ id: 'c', source: 'endpoint' })).toMatchObject({ source: 'Provider endpoint', sourceKind: 'endpoint' });
    expect(agentBuilderModelOption({ id: 'd', source: 'catalog' })).toMatchObject({ source: 'Curated catalog', sourceKind: 'catalog' });
    expect(agentBuilderModelOption({ id: 'e', source: 'user' })).toMatchObject({ source: 'User setting', sourceKind: 'user' });
    expect(agentBuilderModelOption({ id: 'f', source: 'static' })).not.toHaveProperty('price');
  });

  it('treats cached account models as account models, from the host mapping, and loads nothing by itself', async () => {
    const b = await builder({ listed: () => [bundled, account('gpt-6-sol')], loadModels: () => new Promise(() => {}) });
    await b.pump();
    expect(b.button().textContent).toBe('Refresh models from Codex');
    expect(b.status()).toBe(`2 models · Bundled catalog, ${ACCOUNT_LABEL}.`);
    expect(b.loadRequests()).toBe(0);
  });

  it('shows the outcome of a load with the Codex version, and keeps it through a later ordinary list response', async () => {
    let listed = [bundled];
    const load = deferred<{ models: AgentBuilderModelOption[]; message: string }>();
    const b = await builder({ listed: () => listed, loadModels: () => load.promise });
    await b.pump();
    expect(b.status()).toBe('1 bundled model. Account models load from Codex.');
    expect(b.button().textContent).toBe('Load models from Codex');

    b.click();
    expect(b.status()).toBe('Checking Codex and loading account models...');
    expect(b.button().disabled).toBe(true);
    await b.pump();
    // An ordinary list response while the load runs leaves the load showing.
    b.relist();
    await b.pump();
    expect(b.status()).toBe('Checking Codex and loading account models...');
    expect(b.button().disabled).toBe(true);

    listed = [bundled, account('gpt-6.1-sol')];
    load.resolve({ models: listed, message: '1 model loaded from Codex 0.163.0.' });
    await flush();
    expect(b.status()).toBe('1 model loaded from Codex 0.163.0.');
    expect(b.button().textContent).toBe('Refresh models from Codex');
    expect(b.button().disabled).toBe(false);

    b.relist();
    await b.pump();
    expect(b.status()).toBe('1 model loaded from Codex 0.163.0.');
    expect(b.button().textContent).toBe('Refresh models from Codex');
  });

  it.each([
    ['an empty answer', async () => ({ models: [bundled], message: 'Codex 0.163.0 returned no account models. Nothing was saved; the earlier list and your model text are unchanged.' })],
    ['a cancelled selection', async () => ({ models: [bundled], message: CODEX_REFRESH_MESSAGES.cancelled })],
    ['an error', async () => { throw new Error('Codex CLI is not logged in.'); }],
  ] as Array<[string, Load]>)('keeps the outcome of %s until the next load', async (_name, loadModels) => {
    const b = await builder({ listed: () => [bundled], loadModels });
    await b.pump();
    b.click();
    await b.pump();
    const outcome = b.status();
    expect(outcome).not.toBe('Checking Codex and loading account models...');
    expect(outcome).not.toBe('1 bundled model. Account models load from Codex.');
    expect(b.button().textContent).toBe('Load models from Codex');
    expect(b.button().disabled).toBe(false);
    b.relist();
    await b.pump();
    expect(b.status()).toBe(outcome);
  });

  it('a list response the host sent before it saw the load does not undo the load on the page', async () => {
    let listed = [bundled];
    let message = '1 model loaded from Codex 0.162.0.';
    const b = await builder({
      listed: () => listed,
      loadModels: async () => { listed = [bundled, account('gpt-6-sol')]; return { models: listed, message }; },
    });
    await b.pump();
    b.click();
    await b.pump();
    expect(b.status()).toBe('1 model loaded from Codex 0.162.0.');

    message = '1 model loaded from Codex 0.163.0.';
    b.click();
    // Sent by the host for an earlier request, before it received this load.
    b.deliver({ command: 'models', providerId: 'codex', models: listed, loadState: { loading: false, outcome: '1 model loaded from Codex 0.162.0.' } });
    expect(b.status()).toBe('Checking Codex and loading account models...');
    expect(b.button().disabled).toBe(true);
    await b.pump();
    expect(b.status()).toBe('1 model loaded from Codex 0.163.0.');
    expect(b.button().disabled).toBe(false);
  });

  it('a page rebuilt by the cache write during the load gets the outcome, whichever message arrives first', async () => {
    // The outcome arrives at the rebuilt page first.
    let listed = [bundled];
    let b = await builder({
      listed: () => listed,
      loadModels: async () => {
        listed = [bundled, account('gpt-6-sol')];
        AgentBuilderPanel.refreshCurrent();
        await flush();
        return { models: listed, message: '1 model loaded from Codex 0.163.0.' };
      },
    });
    await b.pump();
    const first = b.rendered();
    b.click();
    await b.pump();
    expect(b.rendered()).not.toBe(first);
    expect(b.status()).toBe('1 model loaded from Codex 0.163.0.');
    await b.pump();
    expect(b.status()).toBe('1 model loaded from Codex 0.163.0.');
    expect(b.button().textContent).toBe('Refresh models from Codex');

    // The rebuilt page's own list response arrives while the load still runs, and the outcome after it.
    listed = [bundled];
    const finish = deferred<void>();
    b = await builder({
      listed: () => listed,
      loadModels: async () => {
        listed = [bundled, account('gpt-6-sol')];
        AgentBuilderPanel.refreshCurrent();
        await finish.promise;
        return { models: listed, message: '1 model loaded from Codex 0.163.0.' };
      },
    });
    await b.pump();
    const before = b.rendered();
    b.click();
    await b.pump();
    expect(b.rebuild()).toBe(true);
    expect(b.rendered()).not.toBe(before);
    expect(b.status()).toBe('Checking Codex and loading account models...');
    expect(b.button().disabled).toBe(true);
    await b.pump();
    expect(b.status()).toBe('Checking Codex and loading account models...');
    finish.resolve();
    await flush();
    expect(b.status()).toBe('1 model loaded from Codex 0.163.0.');
    expect(b.button().disabled).toBe(false);

    // The outcome is posted while the rebuilt page is still loading, and lost; the page's list response carries it.
    listed = [bundled];
    b = await builder({
      listed: () => listed,
      loadModels: async () => {
        listed = [bundled, account('gpt-6-sol')];
        AgentBuilderPanel.refreshCurrent();
        await flush();
        b.drop(true);
        return { models: listed, message: '1 model loaded from Codex 0.163.0.' };
      },
    });
    await b.pump();
    b.click();
    await b.pump();
    b.drop(false);
    expect(b.rebuild()).toBe(true);
    expect(b.status()).toBe('Checking Codex and loading account models...');
    await b.pump();
    expect(b.status()).toBe('1 model loaded from Codex 0.163.0.');
    expect(b.button().textContent).toBe('Refresh models from Codex');
    expect(b.button().disabled).toBe(false);
  });
});

describe('Agent Builder action results after closing', () => {
  const { showErrorMessage, showInformationMessage, showWarningMessage } = vscodeMock.window;
  const payload = { name: 'Avery', roleKey: 'senior-dev', providerId: 'roam', model: 'deepseek-v4-pro', systemPrompt: 'Write production code.' };

  async function open(save: () => Promise<MemberAddResult>, promptTemplateAction?: () => Promise<{ ok: boolean; message: string }>) {
    vi.clearAllMocks();
    AgentBuilderPanel.current = undefined;
    vscodeMock.panels.length = 0;
    const getViewModel = vi.fn((): AgentBuilderViewModel | Promise<AgentBuilderViewModel> => view);
    AgentBuilderPanel.createOrShow({} as never, {
      getViewModel, save, promptTemplateAction, listModels: () => [],
      pickIcon: () => undefined, pickFolderAccessFolder: () => undefined, resolveFolderAccessIssues: () => [],
      openSkillLibrary: () => {}, addMcpServer: () => {},
    }, promptTemplateAction ? 'existing' : undefined);
    const [panel] = vscodeMock.panels;
    await vi.waitFor(() => expect(panel.webview.html).toContain('id="saveButton"'));
    const formToken = JSON.parse(panel.webview.html.match(/let formToken = ("[^"]+");/)![1]);
    const accessClosedWebview = vi.fn(() => { throw new Error('Webview is disposed'); });
    const close = () => {
      panel.onDidDispose.mock.lastCall[0]();
      Object.defineProperty(panel, 'webview', { get: accessClosedWebview });
    };
    return { panel, formToken, close, accessClosedWebview, getViewModel };
  }

  it.each([
    { label: 'a refused save', result: { ok: false, message: 'Save refused.' }, notice: showWarningMessage },
    { label: 'a rejected save', result: new Error('Write failed.'), notice: showErrorMessage },
    { label: 'a saved edit', result: { ok: true, message: 'Member saved.' }, notice: showInformationMessage },
    { label: 'a newly added member', result: { ok: true, message: 'Avery was added.', addedMember: { agentId: 'a', name: 'Avery' } }, notice: showInformationMessage },
  ])('reports $label once without using the closed webview', async ({ result, notice }) => {
    const saveResult = deferred<MemberAddResult>();
    const save = vi.fn(() => saveResult.promise);
    const { panel, formToken, close, accessClosedWebview, getViewModel } = await open(save);
    const pending = panel.webview.messageHandler({ command: 'save', formToken, payload });
    expect(save).toHaveBeenCalledOnce();
    close();
    if (result instanceof Error) saveResult.reject(result);
    else saveResult.resolve(result);
    await expect(pending).resolves.toBeUndefined();
    expect(notice).toHaveBeenCalledExactlyOnceWith(`UnodeAi Agent Builder: ${result.message}`);
    expect(showErrorMessage.mock.calls.length + showWarningMessage.mock.calls.length + showInformationMessage.mock.calls.length).toBe(1);
    expect(accessClosedWebview).not.toHaveBeenCalled();
    expect(getViewModel).toHaveBeenCalledOnce();
    expect(panel.dispose).not.toHaveBeenCalled();
  });

  it('reports the added member if the panel closes while preparing the success view', async () => {
    const { panel, formToken, close, accessClosedWebview, getViewModel } = await open(async () => ({
      ok: true, message: 'Avery was added.', addedMember: { agentId: 'a', name: 'Avery' },
    }));
    const viewResult = deferred<AgentBuilderViewModel>();
    getViewModel.mockReturnValueOnce(viewResult.promise);
    const pending = panel.webview.messageHandler({ command: 'save', formToken, payload });
    await vi.waitFor(() => expect(getViewModel).toHaveBeenLastCalledWith('a'));
    close();
    viewResult.reject(new Error('View could not be loaded.'));
    await expect(pending).resolves.toBeUndefined();
    expect(showInformationMessage).toHaveBeenCalledExactlyOnceWith('UnodeAi Agent Builder: Avery was added.');
    expect(showWarningMessage).not.toHaveBeenCalled();
    expect(showErrorMessage).not.toHaveBeenCalled();
    expect(accessClosedWebview).not.toHaveBeenCalled();
    expect(panel.dispose).not.toHaveBeenCalled();
  });

  it.each([
    { result: { ok: true, message: 'Prompt updated.' }, notice: showInformationMessage },
    { result: { ok: false, message: 'Prompt update refused.' }, notice: showWarningMessage },
    { result: new Error('Prompt update failed.'), notice: showErrorMessage },
  ])('reports "$result.message" once after closing', async ({ result, notice }) => {
    const actionResult = deferred<{ ok: boolean; message: string }>();
    const action = vi.fn(() => actionResult.promise);
    const { panel, close, accessClosedWebview, getViewModel } = await open(vi.fn(), action);
    const pending = panel.webview.messageHandler({ command: 'promptTemplateAction', action: 'adopt' });
    expect(action).toHaveBeenCalledExactlyOnceWith('existing', 'adopt');
    close();
    if (result instanceof Error) actionResult.reject(result);
    else actionResult.resolve(result);
    await expect(pending).resolves.toBeUndefined();
    expect(notice).toHaveBeenCalledExactlyOnceWith(`UnodeAi Agent Builder: ${result.message}`);
    expect(showErrorMessage.mock.calls.length + showWarningMessage.mock.calls.length + showInformationMessage.mock.calls.length).toBe(1);
    expect(accessClosedWebview).not.toHaveBeenCalled();
    expect(getViewModel).toHaveBeenCalledOnce();
  });
});

describe('AgentBuilderPanel registry refresh', () => {
  it('ignores a pending render from a closed panel and logs a failed refresh of the new one', async () => {
    AgentBuilderPanel.current = undefined;
    vscodeMock.panels.length = 0;
    let resolveOld!: (value: AgentBuilderViewModel) => void;
    const pending = new Promise<AgentBuilderViewModel>(resolve => { resolveOld = resolve; });
    const getViewModel = vi.fn(() => Promise.resolve(view)).mockReturnValueOnce(pending);
    const deps = { getViewModel, listModels: () => [], save: async () => ({ ok: true, message: 'saved' }),
      pickIcon: async () => undefined, pickFolderAccessFolder: async () => undefined, resolveFolderAccessIssues: () => [],
      openSkillLibrary: () => {}, addMcpServer: () => {} };
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      AgentBuilderPanel.createOrShow({} as never, deps);
      const [closed] = vscodeMock.panels;
      closed.onDidDispose.mock.calls[0][0]();
      const writeClosed = vi.fn(() => { throw new Error('Webview is disposed'); });
      Object.defineProperty(closed, 'title', { set: writeClosed });
      Object.defineProperty(closed.webview, 'html', { set: writeClosed });
      AgentBuilderPanel.createOrShow({} as never, deps);
      const replacement = vscodeMock.panels[1];
      await vi.waitFor(() => expect(replacement.webview.html).toContain('id="systemPrompt"'));
      const html = replacement.webview.html;
      resolveOld(view);
      await Promise.resolve();
      expect(writeClosed).not.toHaveBeenCalled();
      expect(replacement.webview.html).toBe(html);
      expect(logged).not.toHaveBeenCalled();

      const failure = new Error('fixture view refresh failed');
      getViewModel.mockRejectedValueOnce(failure);
      AgentBuilderPanel.refreshCurrent();
      await vi.waitFor(() => expect(logged).toHaveBeenCalledExactlyOnceWith('[Agent Builder] Could not render the panel.', failure));
    } finally {
      AgentBuilderPanel.current = undefined;
      logged.mockRestore();
    }
  });

  it('boot requests local models; an explicit connection change requests discovery, and stale host replies cannot replace the selection', async () => {
    AgentBuilderPanel.current = undefined; vscodeMock.panels.length = 0;
    const requests: Array<{ provider: string; allowRemote: boolean; current(): boolean; release(value: AgentBuilderModelOption[]): void }> = [];
    AgentBuilderPanel.createOrShow({} as never, {
      getViewModel: () => ({ ...view, providers: [...view.providers, { ...view.providers[0], id: 'other', connectionId: 'other', name: 'Other' }] }),
      listModels: (provider, _base, intent) => new Promise(resolve => requests.push({ provider, allowRemote: intent!.allowRemote, current: intent!.isCurrent, release: resolve })),
      save: async () => ({ ok: true, message: 'saved' }), pickIcon: async () => undefined,
      pickFolderAccessFolder: async () => undefined, resolveFolderAccessIssues: () => [], openSkillLibrary: () => {}, addMcpServer: () => {},
    });
    await vi.waitFor(() => expect(vscodeMock.panels[0]?.webview.html).toContain('id="provider"'));
    const panel = vscodeMock.panels[0]; const page = bootWebviewScript(panel.webview.html, { initialValues: { provider: 'roam' } });
    const initial = page.postedMessages.filter((message: any) => message.command === 'listModels') as any[];
    expect(initial.length).toBeGreaterThan(0); expect(initial.every(message => message.allowRemote === false)).toBe(true);
    const first = panel.webview.messageHandler(initial.at(-1)); await vi.waitFor(() => expect(requests).toHaveLength(1));
    const instance = AgentBuilderPanel.current as any; const getViewModel = instance.deps.getViewModel;
    instance.deps.getViewModel = async () => { throw Error('fixture view refresh failed'); };
    await expect(instance.render()).rejects.toThrow('fixture view refresh failed');
    instance.deps.getViewModel = getViewModel; expect(requests[0].current()).toBe(true);
    const provider = page.elements.get('provider')!; provider.id = 'provider'; provider.value = 'other';
    for (const listener of page.listeners.change ?? []) listener({ target: provider });
    const selected = page.postedMessages.filter((message: any) => message.command === 'listModels').at(-1) as any;
    expect(selected).toMatchObject({ providerId: 'other', allowRemote: true });
    const second = panel.webview.messageHandler(selected); await vi.waitFor(() => expect(requests).toHaveLength(2));
    expect(requests[0].current()).toBe(false); expect(requests[1].current()).toBe(true);
    requests[1].release([{ id: 'codex-current', name: 'Current' }]); await second;
    requests[0].release([{ id: 'roam-stale', name: 'Stale' }]); await first;
    const replies = panel.webview.postMessage.mock.calls.map((call: any[]) => call[0]).filter((message: any) => message.command === 'models');
    expect(replies).toHaveLength(1); expect(replies[0]).toMatchObject({ providerId: 'other', models: [{ id: 'codex-current' }] });
    AgentBuilderPanel.current = undefined;
  });

  // v0.9.111 (the Owner, 2026-11-28): the native image switch's button reaches the host, which flips it and sends the open
  // form the switch's new state. Codex's audit of a1f90731, F1: the form itself is never rebuilt for it.
  it('turns the native image switch on or off from its button message, ignoring anything else, without rebuilding the form', async () => {
    AgentBuilderPanel.current = undefined; vscodeMock.panels.length = 0;
    let stored = false;
    const set = vi.fn(async (on: boolean) => { stored = on; });
    const getViewModel = vi.fn(async () => ({ ...view, nativeImageSwitchOn: stored,
      ...(stored ? {} : { nativeImageUnavailable: 'no Codex version has passed the checks yet.' }) }));
    AgentBuilderPanel.createOrShow({} as never, {
      getViewModel, listModels: () => [], save: async () => ({ ok: true, message: 'saved' }), pickIcon: async () => undefined,
      pickFolderAccessFolder: async () => undefined, resolveFolderAccessIssues: () => [], openSkillLibrary: () => {}, addMcpServer: () => {},
      setNativeImageSwitch: set,
    });
    await vi.waitFor(() => expect(getViewModel).toHaveBeenCalledTimes(1));
    const panel = vscodeMock.panels[0];
    const html = panel.webview.html;
    const states = () => panel.webview.postMessage.mock.calls.map((call: any[]) => call[0]).filter((message: any) => message.command === 'nativeImageSwitchState');
    await panel.webview.messageHandler({ command: 'setNativeImageSwitch', payload: 'on' });
    expect(set).toHaveBeenLastCalledWith(true);
    expect(states().at(-1)).toEqual({ command: 'nativeImageSwitchState', on: true, text: nativeImageSwitchText(true), codexStatus: '' });
    await panel.webview.messageHandler({ command: 'setNativeImageSwitch', payload: 'off' });
    expect(set).toHaveBeenLastCalledWith(false);
    expect(states().at(-1)).toEqual({ command: 'nativeImageSwitchState', on: false, text: nativeImageSwitchText(false),
      codexStatus: nativeImageStatusText(true, 'no Codex version has passed the checks yet.') });
    for (const payload of [true, 'yes', undefined]) await panel.webview.messageHandler({ command: 'setNativeImageSwitch', payload });
    expect(set).toHaveBeenCalledTimes(2);
    expect(states()).toHaveLength(2);
    expect(panel.webview.html).toBe(html);
    // A write that fails still sends the form what is stored.
    set.mockImplementationOnce(async () => { throw new Error('storage failed'); });
    try { await panel.webview.messageHandler({ command: 'setNativeImageSwitch', payload: 'on' }); } catch { /* the handler's own outcome */ }
    expect(states()).toHaveLength(3);
    expect(states().at(-1)).toMatchObject({ on: false });
    expect(panel.webview.html).toBe(html);
    AgentBuilderPanel.current = undefined;
  });

  // Codex's audit of a1f90731, F1, through the production page script: unsaved edits survive a click on the switch.
  it('keeps unsaved edits when the native image switch is clicked, and updates only the switch line and the native status', async () => {
    AgentBuilderPanel.current = undefined; vscodeMock.panels.length = 0;
    let on = false;
    const getViewModel = async () => ({ ...view, mode: 'edit' as const, mediaModelsAvailable: true, nativeImageSwitchOn: on,
      ...(on ? {} : { nativeImageUnavailable: 'no Codex version has passed the checks yet.' }),
      agent: { id: 'codex-a', name: 'Codex A', role: 'senior-dev', roleLabel: 'Senior Developer', providerId: 'codex', model: 'm', backend: 'codex',
        systemPrompt: 'Persisted instructions', skillIds: [], playbooks: [], mcpServers: [], mediaModels: { imageGeneration: { connectionId: 'codex-cli', modelId: 'unode-codex-native-image-v1' } } } as never });
    AgentBuilderPanel.createOrShow({} as never, { getViewModel, listModels: () => [], save: async () => ({ ok: true, message: 'saved' }),
      pickIcon: async () => undefined, pickFolderAccessFolder: async () => undefined, resolveFolderAccessIssues: () => [], openSkillLibrary: () => {}, addMcpServer: () => {},
      setNativeImageSwitch: value => { on = value; } });
    await vi.waitFor(() => expect(vscodeMock.panels[0]?.webview.html).toContain('Native image generation: Off'));
    const panel = vscodeMock.panels[0];
    const firstHtml = panel.webview.html;
    const page = bootWebviewScript(firstHtml, { initialValues: { provider: 'codex', media_imageGeneration: 'codex-native', systemPrompt: 'Persisted instructions' } });
    const prompt = { id: 'systemPrompt', value: 'Persisted instructions', closest: () => null };
    page.elements.set('systemPrompt', prompt as never);
    prompt.value = 'Unsaved user instructions that must survive';
    for (const listener of page.listeners.input ?? []) listener({ target: prompt });
    for (const message of page.postedMessages) await panel.webview.messageHandler(message);
    expect(page.postedMessages).toContainEqual({ command: 'formDirty' });
    const fire = (target: object) => { for (const listener of page.listeners.change ?? []) listener({ target: Object.assign(target, { id: 'media_imageGeneration', closest: () => null, matches: () => false }) }); };
    fire({});
    const select = page.elements.get('media_imageGeneration')!;
    fire(select);
    const status = () => String(page.elements.get('media_imageGeneration_status')?.textContent ?? '');
    expect(status()).toContain('no Codex version has passed the checks yet.');
    // The production click handler, then the host, then the host's reply to the page.
    const button = { dataset: { nativeImageSwitch: 'on' } };
    const before = page.postedMessages.length;
    for (const listener of page.listeners.click ?? []) listener({ target: { closest: (selector: string) => selector === 'button[data-native-image-switch]' ? button : null } });
    const sent = page.postedMessages.slice(before);
    expect(sent).toEqual([{ command: 'setNativeImageSwitch', payload: 'on' }]);
    for (const message of sent) await panel.webview.messageHandler(message);
    expect(on).toBe(true);
    expect(panel.webview.html).toBe(firstHtml);
    const reply = panel.webview.postMessage.mock.calls.map((call: any[]) => call[0]).filter((message: any) => message.command === 'nativeImageSwitchState');
    expect(reply).toHaveLength(1);
    for (const listener of page.listeners.message ?? []) listener({ data: reply[0] });
    expect(page.elements.get('native_image_switch_text')!.textContent).toBe(nativeImageSwitchText(true));
    const shown = page.elements.get('native_image_switch_button')!;
    expect(shown.dataset.nativeImageSwitch).toBe('off');
    expect(shown.textContent).toBe('Turn off');
    expect(status()).toBe('');
    expect(prompt.value).toBe('Unsaved user instructions that must survive');
    expect(select.value).toBe('codex-native');
    AgentBuilderPanel.current = undefined;
  });

  // Codex's audit of a1f90731, N2: the switch follows the form's connection, not the one the form opened with.
  it('shows the native image switch while the form\u2019s connection is Codex, whatever the form opened with', () => {
    const html = renderAgentBuilderHtml({ cspSource: 'test:' } as never, { ...view, mode: 'edit', mediaModelsAvailable: true,
      agent: { id: 'roam-a', name: 'Roam A', role: 'senior-dev', roleLabel: 'Senior Developer', providerId: 'roam', model: 'm', backend: 'openai-compat',
        systemPrompt: 'Instructions', skillIds: [], playbooks: [], mcpServers: [], mediaModels: {} } as never });
    expect(html).toContain('<div class="status-line" id="native_image_switch" hidden>');
    const page = bootWebviewScript(html, { initialValues: { provider: 'roam', media_imageGeneration: 'inherit' } });
    const provider = page.elements.get('provider')!; provider.id = 'provider';
    const choose = (value: string) => { provider.value = value; for (const listener of page.listeners.change ?? []) listener({ target: provider }); };
    choose('codex');
    expect(page.elements.get('native_image_switch')!.hidden).toBe(false);
    choose('roam');
    expect(page.elements.get('native_image_switch')!.hidden).toBe(true);
  });

  it('preserves unsaved form HTML after the webview reports a dirty form', async () => {
    AgentBuilderPanel.current = undefined;
    vscodeMock.panels.length = 0;
    const getViewModel = vi.fn(async () => view);
    AgentBuilderPanel.createOrShow({} as never, {
      getViewModel,
      listModels: async () => [],
      save: async () => ({ ok: true, message: 'saved' }),
      pickIcon: async () => undefined,
      pickFolderAccessFolder: async () => undefined,
      resolveFolderAccessIssues: async () => [],
      openSkillLibrary: async () => {},
      addMcpServer: async () => {},
    });

    await vi.waitFor(() => expect(vscodeMock.panels[0]?.webview.html).toContain('id="systemPrompt"'));
    const panel = vscodeMock.panels[0];
    const unsavedHtml = panel.webview.html;

    await panel.webview.messageHandler({ command: 'formDirty' });
    AgentBuilderPanel.refreshCurrent();

    await vi.waitFor(() => expect(panel.webview.postMessage).toHaveBeenCalledWith({ command: 'mcpServers', servers: view.mcpServers }));
    expect(panel.webview.html).toBe(unsavedHtml);
  });
});

describe('skill picker logic', () => {
  it('allows any number of progressive playbooks', () => {
    expect(canSelectPlaybook(['a', 'b', 'c', 'd', 'e'], 'f')).toBe(true);
    expect(canSelectPlaybook(['a', 'b', 'c', 'd', 'e'], 'b')).toBe(true);
    expect(canSelectPlaybook(['a', 'b', 'c', 'd'], 'e')).toBe(true);
  });

  it('narrows by search, category, role, and sort mode', () => {
    expect(selectVisibleSkills(view.catalog.skills, { query: 'keyboard' }).map((s) => s.id))
      .toEqual(['accessibility-audit']);
    expect(selectVisibleSkills(view.catalog.skills, { category: 'infrastructure' }).map((s) => s.id))
      .toEqual(['ci-pipeline-review']);
    expect(selectVisibleSkills(view.catalog.skills, { role: 'reviewer' }, view.roles).map((s) => s.id))
      .toEqual(['code-review']);
    expect(selectVisibleSkills(view.catalog.skills, { sort: 'newest' }).map((s) => s.id)[0])
      .toBe('ci-pipeline-review');
    expect(selectVisibleSkills(view.catalog.skills, { sort: 'most-used' }).map((s) => s.id)[0])
      .toBe('accessibility-audit');
  });
});

describe('describeAgentBuilderSaveProblem (specific save errors)', () => {
  const ok = {
    name: 'CEO', roleKey: 'custom', customRole: 'Chief Exec', providerId: 'roam',
    model: 'deepseek-v4-pro', systemPrompt: 'Lead the company.',
  };

  it('returns undefined for a valid payload', () => {
    expect(describeAgentBuilderSaveProblem(ok, view)).toBeUndefined();
  });

  it('names a custom agent missing its system prompt (the CEO repro)', () => {
    const msg = describeAgentBuilderSaveProblem({ ...ok, systemPrompt: '   ' }, view);
    expect(msg).toMatch(/System prompt/);
  });

  it('names a missing custom role name', () => {
    const msg = describeAgentBuilderSaveProblem({ ...ok, customRole: '' }, view);
    expect(msg).toMatch(/Custom role name/);
  });

  it('lists multiple missing required fields together', () => {
    const msg = describeAgentBuilderSaveProblem({ roleKey: 'custom' }, view) ?? '';
    expect(msg).toMatch(/Name/);
    expect(msg).toMatch(/Model/);
    expect(msg).toMatch(/System prompt/);
  });

  it('flags an unknown provider specifically', () => {
    expect(describeAgentBuilderSaveProblem({ ...ok, providerId: 'nope' }, view)).toMatch(/unknown provider/i);
  });
});

describe('parseAgentBuilderSavePayload', () => {
  it('shows saved media choices in a collapsed section and accepts only the supported selection shape', () => {
    const mediaModels = { imageGeneration: { connectionId: 'unode', modelId: 'gpt-image-2' }, transcription: 'off' as const };
    const mediaView: AgentBuilderViewModel = { ...view, mode: 'edit', mediaModelsAvailable: true,
      unavailableMediaModels: ['imageGeneration'], agent: {
        id: 'media-agent', name: 'Agent', role: 'senior-dev', roleLabel: 'Senior Developer',
        providerId: 'roam', model: 'deepseek-v4-pro', systemPrompt: 'Instructions',
        skillIds: [], playbooks: [], mcpServers: [], mediaModels,
      } };
    const html = renderAgentBuilderHtml({ cspSource: 'test:' } as never, mediaView);
    expect(html).toMatch(/<details class="panel">\s*<summary>Media models<\/summary>/);
    expect(html).toContain('gpt-image-2 · Unavailable');
    expect(html).toContain('<option value="off" selected>Off</option>');
    const base = { name: 'Agent', roleKey: 'senior-dev', providerId: 'roam', model: 'test-model', systemPrompt: 'Instructions',
      skillIds: [], playbooks: [], mcpServers: [] };
    expect(parseAgentBuilderSavePayload({ ...base, mediaModels }, mediaView)?.mediaModels).toEqual(mediaModels);
    expect(parseAgentBuilderSavePayload({ ...base, mediaModels }, view)).toBeUndefined();
    expect(parseAgentBuilderSavePayload({ ...base,
      mediaModels: { imageGeneration: { ...mediaModels.imageGeneration, url: 'https://example.test' } } }, mediaView)).toBeUndefined();
  });
  it('keeps the chat audio method on save and labels an existing endpoint choice', () => {
    const chatAudio = { connectionId: 'unode', modelId: 'gemini-3.8-flash', method: 'chat-audio' as const };
    const legacy = { connectionId: 'unode', modelId: 'gpt-transcribe' };
    const mediaView: AgentBuilderViewModel = { ...view, mode: 'edit', mediaModelsAvailable: true,
      agent: { id: 'media-agent', name: 'Agent', role: 'senior-dev', roleLabel: 'Senior Developer',
        providerId: 'roam', model: 'deepseek-v4-pro', systemPrompt: 'Instructions',
        skillIds: [], playbooks: [], mcpServers: [], mediaModels: { transcription: chatAudio } } };
    const render = () => renderAgentBuilderHtml({ cspSource: 'test:' } as never, mediaView);
    expect(render()).toContain('gemini-3.8-flash · chat audio');
    mediaView.agent!.mediaModels = { transcription: legacy };
    expect(render()).toContain('gpt-transcribe · transcription endpoint');
    const payload = { name: 'Agent', roleKey: 'senior-dev', providerId: 'roam', model: 'test-model', systemPrompt: 'Instructions',
      skillIds: [], playbooks: [], mcpServers: [] };
    for (const transcription of [chatAudio, legacy]) {
      expect(parseAgentBuilderSavePayload({ ...payload, mediaModels: { transcription } }, mediaView)?.mediaModels).toEqual({ transcription });
    }
    expect(parseAgentBuilderSavePayload({ ...payload,
      mediaModels: { transcription: { ...chatAudio, method: 'other' } } }, mediaView)).toBeUndefined();
  });

  // v0.9.111 (slice C1, design §5.1): Codex native image generation is its own choice, on a Codex agent.
  it('offers Codex native image generation on a Codex agent, with why it cannot run, and keeps a stored choice elsewhere', () => {
    const NATIVE = { connectionId: 'codex-cli', modelId: 'unode-codex-native-image-v1' };
    const render = (providerId: string, backend: string, mediaModels: Record<string, unknown>) => renderAgentBuilderHtml({ cspSource: 'test:' } as never, {
      ...view, mode: 'edit', mediaModelsAvailable: true, nativeImageUnavailable: 'no Codex version has passed the checks yet.',
      agent: { id: 'media-agent', name: 'Agent', role: 'senior-dev', roleLabel: 'Senior Developer', providerId, model: 'm', systemPrompt: 'Instructions',
        skillIds: [], playbooks: [], mcpServers: [], mediaModels, backend } as never });
    const codex = render('codex', 'codex', { imageGeneration: NATIVE });
    expect(codex).toContain('<option value="codex-native" selected>Codex native (uses your ChatGPT plan; the dollar cost of each image is unknown)</option>');
    expect(codex).toContain('no Codex version has passed the checks yet. No images are generated while it’s off.');
    expect(codex).not.toContain('codex-cli · unode-codex-native-image-v1');
    expect(render('codex', 'codex', { imageGeneration: 'inherit' })).toContain('<option value="codex-native">Codex native');
    const other = render('roam', 'openai-compat', { imageGeneration: NATIVE });
    expect(other).toContain('<option value="codex-native" selected>');
    expect(other).toContain('Only Codex agents can use Codex native.');
    expect(render('roam', 'openai-compat', { imageGeneration: 'inherit' })).not.toContain('<option value="codex-native"');
    expect(nativeImageStatusText(false, undefined)).toMatch('Only Codex agents can use Codex native. Image generation is off for this choice.');
    const base = { name: 'Agent', roleKey: 'senior-dev', providerId: 'roam', model: 'test-model', systemPrompt: 'Instructions', skillIds: [], playbooks: [], mcpServers: [] };
    expect(parseAgentBuilderSavePayload({ ...base, mediaModels: { imageGeneration: NATIVE } }, { ...view, mediaModelsAvailable: true })?.mediaModels)
      .toEqual({ imageGeneration: NATIVE });
    expect(parseAgentBuilderSavePayload({ ...base, mediaModels: { transcription: NATIVE } }, { ...view, mediaModelsAvailable: true })).toBeUndefined();
  });

  // v0.9.111 (the Owner, 2026-11-28): the machine-wide on/off switch, on a Codex agent only.
  it('shows the native image switch on a Codex agent, with its state and the button that flips it', () => {
    const render = (backend: string, on: boolean) => renderAgentBuilderHtml({ cspSource: 'test:' } as never, {
      ...view, mode: 'edit', mediaModelsAvailable: true, nativeImageSwitchOn: on,
      ...(on ? {} : { nativeImageUnavailable: 'no Codex version has passed the checks yet.' }),
      agent: { id: 'media-agent', name: 'Agent', role: 'senior-dev', roleLabel: 'Senior Developer', providerId: backend === 'codex' ? 'codex' : 'roam', model: 'm',
        systemPrompt: 'Instructions', skillIds: [], playbooks: [], mcpServers: [], mediaModels: { imageGeneration: { connectionId: 'codex-cli', modelId: 'unode-codex-native-image-v1' } }, backend } as never });
    const off = render('codex', false);
    expect(off).toContain('Native image generation: Off');
    expect(off).toContain('data-native-image-switch="on">Turn on</button>');
    const on = render('codex', true);
    expect(on).toContain('Native image generation: On');
    expect(on).toContain('Each image uses your ChatGPT plan.');
    expect(on).toContain('data-native-image-switch="off">Turn off</button>');
    expect(on).not.toContain('Not available:');
    // Rendered hidden on another connection, so a change to Codex in the same form can show it (audit of a1f90731, N2).
    expect(render('openai-compat', true)).toContain('<div class="status-line" id="native_image_switch" hidden>');
    expect(on).toContain('<div class="status-line" id="native_image_switch"><span id="native_image_switch_text">');
    expect(nativeImageSwitchControl(false)).toContain('there are none yet');
    // The Owner, 2026-11-28: Off is not "no images": an inherited or API image model is untouched by this switch.
    for (const state of [false, true]) expect(nativeImageSwitchControl(state)).toContain('Agents set to Inherit or an API image model are not affected');
  });

  // Codex's audit of 89c8a5e3, N1: the status line follows the selected choice, and a Specific model over a stored native
  // choice is not a chosen model.
  it('keeps the image status line true to the selection, and does not save native again for an unchosen Specific model', () => {
    const NATIVE = { connectionId: 'codex-cli', modelId: 'unode-codex-native-image-v1' };
    const html = renderAgentBuilderHtml({ cspSource: 'test:' } as never, {
      ...view, mode: 'edit', mediaModelsAvailable: true, nativeImageUnavailable: 'no Codex version has passed the checks yet.',
      agent: { id: 'media-agent', name: 'Agent', role: 'senior-dev', roleLabel: 'Senior Developer', providerId: 'codex', model: 'm',
        systemPrompt: 'Instructions', skillIds: [], playbooks: [], mcpServers: [], mediaModels: { imageGeneration: NATIVE }, backend: 'codex' } as never });
    const boot = bootWebviewScript(html, { initialValues: { provider: 'codex', media_imageGeneration: 'codex-native', name: 'Agent', model: 'm' } });
    const fire = (target: object) => { for (const listener of boot.listeners.change ?? []) listener({ target: Object.assign(target, { id: 'media_imageGeneration', closest: () => null, matches: () => false }) }); };
    fire({});
    const select = boot.elements.get('media_imageGeneration')!;
    const change = () => fire(select);
    const status = () => String(boot.elements.get('media_imageGeneration_status')?.textContent ?? '');
    expect(status()).toContain('no Codex version has passed the checks yet.');
    select.value = 'inherit'; change();
    expect(status()).toBe('');
    select.value = 'specified'; change();
    expect(status()).toBe('');
    for (const listener of boot.listeners.click ?? []) listener({ target: { closest: (selector: string) => (selector === '#saveButton' ? {} : null) } });
    expect(status()).toBe('Choose a connection and model.');
    expect(boot.postedMessages.some((message) => (message as { command?: string }).command === 'save')).toBe(false);
  });

  it('accepts only three-state intent for a host-listed builtin and strips forged authority/restore fields', () => {
    const commandView = { ...view, roles: view.roles.map(role => ({ ...role, commandToolDefaults: { deniedTools: [] } })) };
    const base = { name: 'Agent', roleKey: 'senior-dev', providerId: 'roam', model: 'test-model', systemPrompt: 'Instructions',
      skillIds: [], playbooks: [], mcpServers: [] };
    for (const executePreference of ['template', 'allow', 'deny']) {
      const parsed = parseAgentBuilderSavePayload({ ...base, executePreference, builtinToolDefaultsRevision: 1,
        trusted: true, source: 'host-owned', permissionRestoreOnly: true, allowedToolCeiling: ['execute'] }, commandView);
      expect(parsed?.executePreference).toBe(executePreference);
      for (const field of ['trusted', 'source', 'builtinToolDefaultsRevision', 'permissionRestoreOnly', 'allowedToolCeiling']) expect(parsed).not.toHaveProperty(field);
    }
    for (const executePreference of ['', true, 'yes', null, {}, ['deny']]) {
      expect(parseAgentBuilderSavePayload({ ...base, executePreference }, commandView)).toBeUndefined();
    }
    expect(parseAgentBuilderSavePayload({ ...base, roleKey: 'custom', customRole: 'Custom', executePreference: 'template' }, commandView)).toBeUndefined();
    expect(parseAgentBuilderSavePayload(base, commandView)).not.toHaveProperty('executePreference');
  });
  it('accepts a save payload with backup model and tool protocol', () => {
    const parsed = parseAgentBuilderSavePayload({
      name: 'Feature Builder',
      roleKey: 'senior-dev',
      providerId: 'roam',
      model: 'new-live-model',
      fallbackModel: 'backup-live-model',
      toolProtocol: 'xml',
      systemPrompt: 'Build carefully.',
      skillIds: ['code-generation', 'testing', 'unknown'],
      playbooks: ['code-generation', 'code-review', 'accessibility-audit', 'ci-pipeline-review'],
      mcpServers: ['github', 'missing'],
      folderAccess: [{ path: 'src', permission: 'readwrite' }, { path: 'docs', permission: 'read' }],
      icon: 'F',
      color: '#336699',
    }, view);

    expect(parsed).toMatchObject({
      name: 'Feature Builder',
      roleKey: 'senior-dev',
      providerId: 'roam',
      model: 'new-live-model',
      fallbackModel: 'backup-live-model',
      toolProtocol: 'xml',
      skillIds: ['code-generation', 'testing'],
      playbooks: ['code-generation', 'code-review', 'accessibility-audit', 'ci-pipeline-review'],
      mcpServers: ['github'],
      folderAccess: [{ path: 'src', permission: 'readwrite' }, { path: 'docs', permission: 'read' }],
      icon: 'F',
      color: '#336699',
    });
  });

  it('accepts small data URI image icons and rejects oversized image icons', () => {
    const icon = 'data:image/png;base64,eA==';
    const base = {
      name: 'Feature Builder',
      roleKey: 'senior-dev',
      providerId: 'roam',
      model: 'new-live-model',
      systemPrompt: 'Build carefully.',
      skillIds: [],
      playbooks: [],
      mcpServers: [],
    };

    expect(parseAgentBuilderSavePayload({ ...base, icon }, view)?.icon).toBe(icon);
    expect(parseAgentBuilderSavePayload({ ...base, icon: `data:image/png;base64,${'A'.repeat(100_000)}` }, view)?.icon)
      .toBeUndefined();
  });

  it('rejects malformed folder access rows instead of widening the sandbox', () => {
    const base = { name: 'A', roleKey: 'senior-dev', providerId: 'roam', model: 'm', systemPrompt: 'x', skillIds: [], playbooks: [], mcpServers: [] };
    expect(parseAgentBuilderSavePayload({ ...base, folderAccess: [{ path: 'src', permission: 'read' }] }, view)?.folderAccess)
      .toEqual([{ path: 'src', permission: 'read' }]);
    expect(parseAgentBuilderSavePayload({ ...base, folderAccess: [{ path: 42, permission: 'read' }] }, view)).toBeUndefined();
    expect(parseAgentBuilderSavePayload({ ...base, folderAccess: [{ path: 'src', permission: 'admin' }] }, view)).toBeUndefined();
    expect(describeAgentBuilderSaveProblem({ ...base, folderAccess: [{ path: 'src', permission: 'admin' }] }, view))
      .toMatch(/folder access/i);
  });

  it('offers only global command templates when an agent narrows command access', () => {
    const scopedView: AgentBuilderViewModel = {
      ...view,
      globalCommandPolicy: { approvalMode: 'allowlist', allowedCommands: ['npm test', 'git status'] },
    };
    const base = { name: 'A', roleKey: 'senior-dev', providerId: 'roam', model: 'm', systemPrompt: 'x', skillIds: [], playbooks: [], mcpServers: [] };
    const parsed = parseAgentBuilderSavePayload({
      ...base,
      commandNarrowing: { approvalMode: 'allowlist', allowedCommands: ['npm test'] },
    }, scopedView);
    expect(parsed?.commandNarrowing).toEqual({ approvalMode: 'allowlist', allowedCommands: ['npm test'] });
    expect(parseAgentBuilderSavePayload({
      ...base,
      commandNarrowing: { approvalMode: 'allowlist', allowedCommands: ['npm run arbitrary'] },
    }, scopedView)).toBeUndefined();
    const html = renderAgentBuilderHtml({ cspSource: 'test:' } as any, scopedView);
    expect(html).toContain('Inherit global');
    expect(html).toContain('Restrict to selected');
    expect(html).toContain('globalCommandTemplates');
    expect(html).not.toContain('Add command');
  });

  it('offers a project-approved template too, and names the shells each template is allowed in', () => {
    const scopedView: AgentBuilderViewModel = {
      ...view,
      globalCommandPolicy: {
        approvalMode: 'ask',
        allowedCommands: ['npm test', 'git status'],
        templateShells: { 'npm test': ['cmd.exe', 'PowerShell', 'POSIX shell'], 'git status': ['PowerShell'] },
      },
    };
    const base = { name: 'A', roleKey: 'senior-dev', providerId: 'roam', model: 'm', systemPrompt: 'x', skillIds: [], playbooks: [], mcpServers: [] };
    expect(parseAgentBuilderSavePayload({
      ...base,
      commandNarrowing: { approvalMode: 'allowlist', allowedCommands: ['git status'] },
    }, scopedView)?.commandNarrowing).toEqual({ approvalMode: 'allowlist', allowedCommands: ['git status'] });
    const html = renderAgentBuilderHtml({ cspSource: 'test:' } as any, scopedView);
    expect(html).toContain('"git status":["PowerShell"]');
    expect(html).toContain("shells.className = 'command-shells'");
    expect(html).toContain('A selected command applies only in the shells named beside it.');
  });

  it('builds that list from the configured templates and the project approvals, with each one\'s shells', () => {
    const policy = new CommandPolicy('ask', {
      configured: ['npm test'],
      project: [{ grammar: 'powershell', template: 'git status' }],
    });
    expect(commandNarrowingCeiling(policy)).toEqual({
      approvalMode: 'ask',
      allowedCommands: ['npm test', 'git status'],
      templateShells: { 'npm test': ['cmd.exe', 'PowerShell', 'POSIX shell'], 'git status': ['PowerShell'] },
    });
  });

  it('defaults tool protocol to "auto" (so the backend can pick XML for leakers); keeps explicit choices', () => {
    const base = { name: 'A', roleKey: 'senior-dev', providerId: 'roam', model: 'm', systemPrompt: 'x', skillIds: [], playbooks: [], mcpServers: [] };
    expect(parseAgentBuilderSavePayload({ ...base }, view)?.toolProtocol).toBe('auto');            // missing → auto
    expect(parseAgentBuilderSavePayload({ ...base, toolProtocol: 'auto' }, view)?.toolProtocol).toBe('auto');
    expect(parseAgentBuilderSavePayload({ ...base, toolProtocol: 'native' }, view)?.toolProtocol).toBe('native');
    expect(parseAgentBuilderSavePayload({ ...base, toolProtocol: 'xml' }, view)?.toolProtocol).toBe('xml');
    expect(parseAgentBuilderSavePayload({ ...base, toolProtocol: 'garbage' }, view)?.toolProtocol).toBe('auto'); // unknown → auto
  });

  it('parses + clamps per-agent model fine-tuning (incl. response_format/thinking/stop/tool_choice) and the tier', () => {
    const base = { name: 'A', roleKey: 'senior-dev', providerId: 'roam', model: 'm', systemPrompt: 'x', skillIds: [], playbooks: [], mcpServers: [] };
    const p = parseAgentBuilderSavePayload({
      ...base,
      modelParams: {
        temperature: '0.7', top_p: '0.9', max_tokens: '2048', reasoning_effort: 'high',
        presence_penalty: '0.5', frequency_penalty: '1', response_format: 'json_object',
        thinking_type: 'enabled', thinking_budget_tokens: '4096', tool_choice: 'auto',
        stream: 'disabled', stop: 'END\n###\n',
      },
      contextWindowTokens: '200000',
      tier: 'economy',
    }, view);
    // Regression (Codex): an agent saved through the builder must keep EVERY Settings tuning field — none
    // silently dropped. Same shapes the Settings panel produces (both route through sanitizeParams).
    expect(p?.modelParams).toEqual({
      temperature: 0.7, top_p: 0.9, max_tokens: 2048, reasoning_effort: 'high',
      presence_penalty: 0.5, frequency_penalty: 1, response_format: { type: 'json_object' },
      thinking: { type: 'enabled', budget_tokens: 4096 }, tool_choice: 'auto', stream: false,
      stop: ['END', '###'],
    });
    expect(p?.contextWindowTokens).toBe(200000);
    expect(p?.tier).toBe('economy');
  });

  it('retains sampling fields for a model whose relatives have refused them', () => {
    const base = { name: 'A', roleKey: 'senior-dev', providerId: 'roam', model: 'gpt-5', systemPrompt: 'x', skillIds: [], playbooks: [], mcpServers: [] };
    const p = parseAgentBuilderSavePayload({
      ...base,
      modelParams: { temperature: '0.7', top_p: '0.9', max_tokens: '2048', reasoning_effort: 'high' },
    }, view);

    expect(p?.modelParams).toEqual({ temperature: 0.7, top_p: 0.9, max_tokens: 2048, reasoning_effort: 'high' });
  });

  it('keeps sampling controls editable independent of the model ID', () => {
    const html = renderAgentBuilderHtml({ cspSource: 'vscode-resource:' } as never, view);
    expect(html).toContain("temperature: modelParamValue('mp_temperature')");
    expect(html).not.toContain('modelRejectsSamplingParameters');
  });

  it('clamps an out-of-range fine-tuning value rather than dropping it', () => {
    const base = { name: 'A', roleKey: 'senior-dev', providerId: 'roam', model: 'm', systemPrompt: 'x', skillIds: [], playbooks: [], mcpServers: [] };
    const p = parseAgentBuilderSavePayload({ ...base, modelParams: { top_p: '5', temperature: 'abc' } }, view);
    expect(p?.modelParams).toEqual({ top_p: 1 }); // top_p clamped to its 0–1 max; non-numeric temperature omitted
  });

  it('omits modelParams when all fine-tuning fields are blank, and ignores an invalid tier', () => {
    const base = { name: 'A', roleKey: 'senior-dev', providerId: 'roam', model: 'm', systemPrompt: 'x', skillIds: [], playbooks: [], mcpServers: [] };
    const p = parseAgentBuilderSavePayload({
      ...base,
      modelParams: {
        temperature: '', top_p: '', max_tokens: '', reasoning_effort: '',
        presence_penalty: '', frequency_penalty: '', response_format: '',
        thinking_type: '', thinking_budget_tokens: '', tool_choice: '',
        stream: '', stop: '',
      },
      tier: '',
    }, view);
    expect(p?.modelParams).toBeUndefined(); // → agent uses global defaults
    expect(p?.tier).toBeUndefined();        // → agent follows the role/default tier
  });

  it('requires a custom role label for custom agents', () => {
    expect(parseAgentBuilderSavePayload({
      name: 'CEO Agent',
      roleKey: 'custom',
      providerId: 'roam',
      model: 'deepseek-v4-pro',
      systemPrompt: 'Lead the crew.',
      skillIds: [],
      playbooks: [],
      mcpServers: [],
    }, view)).toBeUndefined();

    expect(parseAgentBuilderSavePayload({
      name: 'CEO Agent',
      roleKey: 'custom',
      customRole: 'CEO',
      providerId: 'roam',
      model: 'custom-live-model',
      systemPrompt: 'Lead the crew.',
      skillIds: [],
      playbooks: [],
      mcpServers: [],
    }, view)?.customRole).toBe('CEO');
  });
});

describe('the webview script must actually RUN (not just be present)', () => {
  // Field report: Save did nothing and the Role dropdown did nothing, while typing still worked. Root cause:
  // `let lastRoleKey = byId('role').value;` sat ABOVE `const byId = …`, so the Temporal Dead Zone threw
  // "Cannot access 'byId' before initialization" at script top level. That killed the ENTIRE script, so no
  // event handler was ever registered — the panel rendered fine but was completely inert (the textarea is
  // native, so typing still worked and it LOOKED healthy). Every existing test only inspected the HTML
  // string, so nothing caught a script that never runs.
  // A permissive DOM stub: any unknown property resolves to a no-op function, so the test asserts "the script
  // RUNS", not "the script only touches the DOM methods I happened to stub". Real errors (TDZ, syntax,
  // referencing an undefined variable) still surface.
  const stubEl = (): Record<string, unknown> =>
    new Proxy(
      { value: '', textContent: '', innerHTML: '', hidden: false, checked: false, disabled: false,
        style: {}, dataset: {}, children: [], length: 0 } as Record<string, unknown>,
      {
        get(target, prop) {
          if (prop in target) { return target[prop as string]; }
          if (prop === Symbol.iterator) { return [][Symbol.iterator]; }
          return () => stubEl();
        },
        set(target, prop, value) { target[prop as string] = value; return true; },
      }
    ) as Record<string, unknown>;

  it('evaluates its top-level script without throwing', () => {
    const html = renderAgentBuilderHtml({ cspSource: 'vscode-resource:' } as never, view);
    const sharedBoot = bootWebviewScript(html);
    expect(sharedBoot.listeners.click, 'the shared harness must see the Save click listener').toBeTruthy();
    expect(sharedBoot.listeners.change, 'the shared harness must see the Role change listener').toBeTruthy();
    const script = html.match(/<script nonce="[^"]*">([\s\S]*?)<\/script>/)?.[1];
    expect(script, 'no script block found in the panel HTML').toBeTruthy();

    // A syntax error surfaces at construction…
    expect(() => new Function('document', 'window', 'acquireVsCodeApi', script!)).not.toThrow();

    // …but the TDZ bug parsed FINE and only threw on execution. This is the assertion that would have
    // caught it: run the top level exactly as the webview does.
    const document = {
      getElementById: () => stubEl(),
      querySelector: () => stubEl(),
      querySelectorAll: () => [],
      createElement: () => stubEl(),
      addEventListener() {},
      body: stubEl(),
    };
    expect(
      () => new Function('document', 'window', 'acquireVsCodeApi', script!)(
        document,
        // NOTE: confirm() returns undefined, exactly as a real VS Code webview does — it stubs the blocking
        // dialogs out. Do not "helpfully" make it return true here; that hides the bug this file exists for.
        { addEventListener() {}, confirm: () => undefined, matchMedia: () => ({ matches: false, addEventListener() {} }) },
        () => ({ postMessage() {}, getState: () => undefined, setState() {} })
      ),
      'the webview script threw at top level — every event handler would be dead (Save and Role do nothing)'
    ).not.toThrow();
  });
});

describe('Build an Agent connection and role choices', () => {
  function open() {
    const extra = { ...view.providers[0], id: 'other', connectionId: 'other' };
    const html = renderAgentBuilderHtml({ cspSource: 'test:' } as never, {
      ...view, providers: [...view.providers, extra],
    });
    const page = bootWebviewScript(html, { initialValues: { provider: 'roam' } });
    const field = (id: string) => page.elements.get(id)!;
    const select = (id: string, value: string) => {
      const target = field(id);
      target.id = id;
      target.value = value;
      for (const listener of page.listeners.change) listener({ target });
    };
    const recommend = (providerId: string, roleKey: string, recommended: string) => {
      for (const listener of page.listeners.message) {
        listener({ data: { command: 'models', providerId, roleKey, recommended, models: [{ id: recommended }] } });
      }
    };
    const selection = () => [field('provider').value, field('model').value];
    return { field, page, select, recommend, selection };
  }

  it('keeps a connection chosen before either of two role choices', () => {
    const { select, recommend, selection, page } = open();
    select('provider', 'other');
    for (const role of ['senior-dev', 'reviewer']) {
      select('role', role);
      expect(page.postedMessages.filter(message => (message as { command?: string }).command === 'listModels').at(-1))
        .toMatchObject({ providerId: 'other', roleKey: role });
      recommend('roam', role, 'deepseek-v4-pro');
      recommend('other', role, 'other-' + role);
      expect(selection()).toEqual(['other', 'other-' + role]);
    }
  });

  it('applies untouched role defaults, then uses a connection chosen after the role', () => {
    const { select, recommend, selection } = open();
    select('role', 'senior-dev');
    expect(selection()).toEqual(['roam', 'deepseek-v4-pro']);
    select('provider', 'other');
    expect(selection()).toEqual(['other', '']);
    recommend('other', 'senior-dev', 'other-default');
    expect(selection()).toEqual(['other', 'other-default']);
    select('role', 'reviewer');
    recommend('other', 'reviewer', 'other-reviewer');
    expect(selection()).toEqual(['other', 'other-reviewer']);
  });

  it('keeps a hand-entered model through a later role recommendation', () => {
    const { field, page, select, recommend, selection } = open();
    select('provider', 'other');
    const model = field('model');
    model.id = 'model';
    model.value = 'other-manual';
    page.dispatchElementEvent(model, 'input', { target: model });
    select('role', 'reviewer');
    recommend('other', 'reviewer', 'other-reviewer');
    expect(selection()).toEqual(['other', 'other-manual']);
  });
});

describe('changing the Role actually changes the role (field bug: it snapped back to the first role)', () => {
  // Root cause of the snap-back: the handler gated the switch on window.confirm(), which a VS Code webview
  // stubs out. It returned undefined, the handler read that as "the user cancelled", and reset the dropdown
  // to the previous role. So the Role select was immovable and Instructions never followed it. These tests
  // DRIVE the handler against a DOM whose confirm() behaves like the real one.
  type El = {
    id: string; value: string; hidden: boolean; textContent: string; checked: boolean;
    dataset: Record<string, string>; style: Record<string, string>;
    closest(sel: string): El | null;
    addEventListener(): void; appendChild(): void; remove(): void; setAttribute(): void;
    querySelectorAll(): El[];
  };

  function boot(initialPrompt: string) {
    const els = new Map<string, El>();
    const el = (id: string): El => {
      const found = els.get(id);
      if (found) { return found; }
      // The state we assert on is real; every other DOM method the panel happens to call resolves to a no-op,
      // so this test stays about behaviour and not about which methods I remembered to stub.
      const state: Record<string, unknown> = {
        id, value: '', hidden: false, textContent: '', checked: false, disabled: false,
        dataset: {}, style: {}, children: [], length: 0,
        closest(sel: string) { return sel === '#' + id ? made : null; },
        querySelectorAll: () => [],
      };
      const made = new Proxy(state, {
        get(target, prop) {
          if (prop in target) { return target[prop as string]; }
          if (prop === Symbol.iterator) { return [][Symbol.iterator]; }
          return () => undefined;
        },
        set(target, prop, value) { target[prop as string] = value; return true; },
      }) as unknown as El;
      els.set(id, made);
      return made;
    };
    el('role').value = 'senior-dev';       // the panel opens on the first role, as it does in the field
    el('systemPrompt').value = initialPrompt;
    el('roleSwitchNotice').hidden = true;  // the markup ships it hidden

    const listeners: Record<string, ((e: unknown) => void)[]> = {};
    const document = {
      getElementById: (id: string) => el(id),
      querySelector: () => el('__q'),
      querySelectorAll: () => [] as El[],
      createElement: () => el('__c'),
      addEventListener(type: string, fn: (e: unknown) => void) { (listeners[type] ??= []).push(fn); },
      body: el('__body'),
    };
    const html = renderAgentBuilderHtml({ cspSource: 'vscode-resource:' } as never, view);
    const script = html.match(/<script nonce="[^"]*">([\s\S]*?)<\/script>/)?.[1];
    new Function('document', 'window', 'acquireVsCodeApi', script!)(
      document,
      { addEventListener() {}, confirm: () => undefined, matchMedia: () => ({ matches: false, addEventListener() {} }) },
      () => ({ postMessage() {}, getState: () => undefined, setState() {} })
    );
    const fire = (type: string, target: El) => listeners[type]?.forEach((fn) => fn({ target }));
    return { el, fire };
  }

  it('adopts the picked role: the dropdown stays put and Name + Instructions follow it', () => {
    const { el, fire } = boot('Write production code.');   // untouched Senior Developer template
    el('role').value = 'reviewer';
    fire('change', el('role'));

    expect(el('role').value, 'the Role dropdown snapped back — the switch was cancelled').toBe('reviewer');
    expect(el('systemPrompt').value).toBe('Review independently.');
    expect(el('name').value).toBe('Reviewer');
  });

  it('when it replaces text the user wrote, the text is offered back — and Restore returns it', () => {
    const { el, fire } = boot('我手写的PM指令：永远先问我再动手。');
    el('role').value = 'reviewer';
    fire('change', el('role'));

    expect(el('role').value).toBe('reviewer');
    expect(el('systemPrompt').value).toBe('Review independently.');
    expect(el('roleSwitchNotice').hidden, 'the replaced text was dropped with no way back').toBe(false);
    expect(el('roleSwitchNoticeText').textContent).toContain('Reviewer');

    fire('click', el('roleSwitchRestore'));
    expect(el('systemPrompt').value).toBe('我手写的PM指令：永远先问我再动手。');
    expect(el('roleSwitchNotice').hidden).toBe(true);
    expect(el('role').value, 'Restore returns the text, not the role').toBe('reviewer');
  });

  it('does not nag when it only replaced an untouched role template', () => {
    const { el, fire } = boot('Write production code.');
    el('role').value = 'reviewer';
    fire('change', el('role'));
    expect(el('roleSwitchNotice').hidden).toBe(true);
  });
});

/**
 * Catalogue order is authoring order. It means something to whoever wrote the catalogue and nothing to
 * someone hunting for one playbook in a list of ninety — which is what the Owner reported.
 *
 * Asserted on the emitted HTML rather than on the comparator, because a sort helper that no renderer calls
 * is the shape this project keeps finding: correct code, nothing proving it is used.
 */
describe('catalogue lists render alphabetically', () => {
  const positionsIn = (html: string, marker: string, names: string[]): number[] =>
    names.map((name) => html.indexOf(`>${name}<`, html.indexOf(marker)));

  it('orders every playbook card by name, whatever order the catalogue supplies', () => {
    const html = renderAgentBuilderHtml({ cspSource: 'vscode-resource:' } as never, view);
    // The fixture supplies Implementation, Review, Accessibility, CI — deliberately not alphabetical.
    const order = positionsIn(html, 'id="skillGrid"', [
      'Accessibility Audit', 'CI Pipeline Review', 'Implementation Playbook', 'Review Playbook',
    ]);
    expect(order.every((at) => at > 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  it('orders every tool row by name', () => {
    const html = renderAgentBuilderHtml({ cspSource: 'vscode-resource:' } as never, {
      ...view,
      capabilities: [
        { id: 'testing', name: 'Testing', description: 'Write tests', category: 'development', requiredTools: ['read', 'write', 'execute'] },
        { id: 'code-generation', name: 'Code Generation', description: 'Write code', category: 'development', requiredTools: ['read', 'write'] },
      ],
    });
    const order = positionsIn(html, 'id="capabilityChecks"', ['Code Generation', 'Testing']);
    expect(order.every((at) => at > 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(html).toContain('Resulting permissions: read files, write files, run commands');
  });
});
it.each(['unmanaged', 'managed', 'unverifiable'] as const)('renders the member policy status in Agent Builder (%s)', kind => {
  const managedPolicy = kind === 'unmanaged' ? undefined : kind === 'unverifiable' ? { notice: 'Organization policy was found but could not be verified, so it is not applied' } : {
    commands: 'Commands: Managed by your organization. Effective: Off',
    web: 'Public web access: Managed by your organization. Effective: off',
  };
  const html = renderAgentBuilderHtml({ cspSource: 'test:' } as never, { ...view, publicSearchAvailable: true, managedPolicy });
  expect(html.includes('Managed by your organization')).toBe(kind === 'managed');
  expect(html.includes('could not be verified')).toBe(kind === 'unverifiable');
  expect(html).toContain('option value="inherit" selected');
});
it('patches Agent Builder policy display without changing the saved form controls', () => {
  const html = renderAgentBuilderHtml({ cspSource: 'test:' } as never, { ...view, publicSearchAvailable: true });
  const boot = bootWebviewScript(html);
  const form = boot.elements.get('executePreference')!; form.value = 'deny';
  const send = (data: unknown) => boot.listeners.message?.forEach(listener => listener({ data }));
  const commands = 'Commands: Managed by your organization. Effective: Off';
  send({ command: 'managedPolicyStatus', lines: [commands], commands });
  expect(boot.elements.get('managedPolicyStatus')).toMatchObject({ hidden: false, textContent: commands });
  expect(boot.elements.get('managedCommandStatus')).toMatchObject({ hidden: false, textContent: commands });
  expect(form.value).toBe('deny');
  send({ command: 'managedPolicyStatus', lines: [] });
  expect(boot.elements.get('managedPolicyStatus')?.hidden).toBe(true);
  expect(boot.elements.get('managedCommandStatus')?.hidden).toBe(true);
  expect(form.value).toBe('deny');
});

describe('Claude subagents in Agent Builder', () => {
  const claude = { ...view.providers[0], id: 'anthropic', claudeSubagentsAvailable: true };
  const base = { ...view, providers: [...view.providers, claude], defaultProviderId: 'anthropic' };
  const raw = { name: 'Agent', roleKey: 'senior-dev', providerId: 'anthropic', model: 'test-model', systemPrompt: 'Instructions',
    skillIds: [], playbooks: [], mcpServers: [] };
  const agent = { id: 'agent', name: 'Agent', role: 'senior-dev', roleLabel: 'Senior Developer',
    providerId: 'anthropic', model: 'test-model', systemPrompt: 'Instructions', skillIds: [], playbooks: [], mcpServers: [] };
  const render = (vm: AgentBuilderViewModel) => renderAgentBuilderHtml({ cspSource: 'test:' } as never, vm);
  it('defaults to On, reads Off, and locks Off when required by the team', () => {
    expect(render(base)).toContain('<option value="on" selected>On</option>');
    expect(render(base)).toContain('On permits native subagents only where the agent’s permissions allow them; read-only or no-write scopes keep them unavailable.');
    const off = { ...base, mode: 'edit' as const, agent: { ...agent, disableNativeSubagents: true } };
    expect(render(off)).toContain('<option value="off" selected>Off</option>');
    const locked = { ...off, agent: { ...agent, subagentsForcedOff: true } };
    const html = render(locked);
    expect(html).toContain('<select id="claudeSubagents" disabled>');
    expect(html).toContain('<option value="off" selected>Off</option>');
    expect(html).toContain('Off is required by the team file.');
    expect(parseAgentBuilderSavePayload({ ...raw, id: agent.id, disableNativeSubagents: false }, locked)).toBeUndefined();
  });
  it.each([['off', true], ['on', false]] as const)('writes %s as %s from the real form script', (choice, disabled) => {
    const boot = bootWebviewScript(render(base), { initialValues: { provider: 'anthropic', claudeSubagents: choice, name: 'Agent', role: 'senior-dev', model: 'test-model', systemPrompt: 'Instructions' } });
    expect(boot.elements.get('claudeSubagentsField')?.hidden).toBe(false);
    for (const listener of boot.listeners.click ?? []) listener({ target: { closest: (selector: string) => selector === '#saveButton' ? {} : null } });
    const save = boot.postedMessages.find((message) => (message as { command?: string }).command === 'save') as { payload: unknown };
    expect(save.payload).toMatchObject({ disableNativeSubagents: disabled });
    expect(parseAgentBuilderSavePayload({ ...raw, disableNativeSubagents: disabled }, base)?.disableNativeSubagents).toBe(disabled);
    expect(parseAgentBuilderSavePayload({ ...raw, providerId: 'roam', disableNativeSubagents: disabled }, base)).toBeUndefined();
    expect(render({ ...base, defaultProviderId: 'roam' })).toContain('id="claudeSubagentsField" hidden');
  });
});
