import type { CommandApprovalMode } from '../backend/CommandPolicy';
import type { ReviewPolicyMode } from '../policy/TeamPolicy';
import type { LocalApplicationSnapshot } from '../office/LocalApplicationCatalog';
import { FILE_EDIT_APPROVAL } from './AutonomyPolicy';

export interface PolicyDisplayFact {
  readonly value: string; readonly source: string; readonly explicit: boolean | 'unknown'; readonly navigation: string;
}
export interface EffectivePolicyView {
  readonly agentId: string;
  readonly askApproval?: string;
  readonly connection: PolicyDisplayFact;
  readonly runCommands: PolicyDisplayFact;
  readonly write: PolicyDisplayFact;
  readonly network: PolicyDisplayFact;
  readonly reviewRule: PolicyDisplayFact;
  readonly imageConnection: PolicyDisplayFact;
  readonly rendererAvailability: PolicyDisplayFact;
}
/** Display inputs are observations of existing owners, never a grant, validator, resolver or execution handle. */
export interface EffectivePolicyObservations {
  agentId: string; connection: string;
  askApproval?: string;
  hostCommands: CommandApprovalMode; commandExplicit: boolean; commandSource: string;
  ordinaryProjectCommands?: boolean;
  hostWrite: 'off' | 'ask' | 'automatic'; writeExplicit: boolean; writeSource: string;
  nativeExecution?: string;
  taskScoped?: boolean;
  network: string; networkExplicit: boolean | 'unknown';
  reviewMode: ReviewPolicyMode; reviewExplicit: boolean;
  imageConnection?: { id: string; supported: boolean; modelId?: string; selection?: 'inherit' | 'specific' };
  imageOff?: boolean;
  rendererSnapshot?: LocalApplicationSnapshot;
}
const COMMAND: Record<CommandApprovalMode, string> = { none: 'Off', ask: 'Ask each', allowlist: 'Allowlist', all: 'Automatic' };
/** Re-derived for display/request only. Its readonly strings are intentionally unusable as execution authority. */
export function effectivePolicyView(input: EffectivePolicyObservations): EffectivePolicyView {
  const fact = (value: string, source: string, explicit: boolean | 'unknown', navigation: string): PolicyDisplayFact => Object.freeze({ value, source, explicit, navigation });
  const native = input.nativeExecution ? ' · ' + input.nativeExecution : '';
  const snapshot = input.rendererSnapshot;
  const applications = snapshot?.applications.filter(app => app.candidate_operations.length > 0 && app.id !== 'windows-pdf');
  const installed = applications?.filter(app => app.installed).map(app => app.name).join(', ');
  return Object.freeze({ agentId: input.agentId,
    ...(input.askApproval ? { askApproval: input.askApproval } : {}),
    connection: fact(input.connection, 'Saved agent connection; inherited-choice provenance not retained', 'unknown', 'Agent Builder'),
    runCommands: fact(`UnodeAi commands: ${input.ordinaryProjectCommands ? 'project checks and verified deletes can run. Other commands may ask' : COMMAND[input.hostCommands]}.${input.taskScoped && input.hostCommands !== 'none' ? ' This task can limit them further.' : ''}${native}`, input.commandSource, input.commandExplicit, 'Settings > Team > Permissions > Commands'),
    write: fact((input.hostWrite === 'off' ? 'UnodeAi file editing is off.'
      : input.hostWrite === 'ask' ? FILE_EDIT_APPROVAL : 'Routine UnodeAi file edits can run automatically.')
      + (input.taskScoped && input.hostWrite !== 'off' ? ' This task may limit where it can write.' : ''),
      input.writeSource, input.writeExplicit, 'Settings > Team > Permissions > File writes'),
    network: fact(input.network, 'Existing web/model/native network choices', input.networkExplicit, 'Settings > Team > Permissions > Network access'),
    reviewRule: fact(({ off: 'Off', 'different-when-author-known': 'Different when author known', 'strict-different-reported-model': 'Require known, different models' })[input.reviewMode], 'Team Rules', input.reviewExplicit, 'Team Rules'),
    imageConnection: fact(input.imageOff ? 'Image generation is off for this agent.'
      : input.imageConnection ? `${input.imageConnection.id}${input.imageConnection.modelId ? ' / ' + input.imageConnection.modelId : ''}${input.imageConnection.selection === 'inherit' ? ' from Defaults' : ''}${input.imageConnection.supported ? '.' : ' can’t generate images here.'}`
        : 'No image connection selected.',
      input.imageOff || input.imageConnection?.selection === 'specific' ? 'Agent Builder media model choice'
        : input.imageConnection?.selection === 'inherit' ? 'Inherited from Settings > Providers > Defaults' : 'Providers image connection choice',
      input.imageOff || (input.imageConnection ? input.imageConnection.selection !== 'inherit' : false), 'Agent Builder > Media models'),
    rendererAvailability: fact(!snapshot ? 'Local apps haven’t been checked.' : installed ? `Found ${installed}. Their document tools haven’t been checked.` : 'No document app found.',
      'Read-only local application snapshot; availability is not permission', false, 'Settings > More > Documents & images'),
  });
}
export function effectivePolicyLines(view: EffectivePolicyView, includeDetails = false): string[] {
  const facts = [
    [`Connection: ${view.connection.value}.`, view.connection],
    [view.runCommands.value, view.runCommands], [view.write.value, view.write], [view.network.value, view.network],
    [`Review rule: ${view.reviewRule.value}.`, view.reviewRule],
    [view.imageConnection.value, view.imageConnection], [view.rendererAvailability.value, view.rendererAvailability],
  ] as const;
  const lines = facts.map(([line, fact]) => {
    if (!includeDetails) return line;
    const choice = fact.explicit === 'unknown' ? 'provenance unknown' : fact.explicit ? 'explicit' : 'inherited/default';
    const source = fact.source.replace(/\.$/, '');
    return `${line} Source: ${source}. Choice: ${choice}. ${fact.navigation}.`;
  });
  return view.askApproval ? [`Ask for approval. ${view.askApproval}`, ...lines] : lines;
}
