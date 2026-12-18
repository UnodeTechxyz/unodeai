import * as vscode from 'vscode';
import { OPENAI_COMPAT_DEFAULT_BASE_URL, resolveOpenAICompatBaseUrl, UNODE_DEFAULT_BASE_URL } from '../../backend/openAICompatBaseUrl';
import { apiKeySecretNameForRoute, captureActiveConnectionProfile, routeForConnectionId } from '../../routes/ConnectionRegistry';
import { ConsentGrantRegistry } from '../../security/ConsentGrants';
import { ConsentDeclines, modelDeclineKey } from '../../security/ImpliedConsent';
import { canonicalDestination, EGRESS_CONSENT_DECLINES_KEY, EGRESS_CONSENT_KEY } from '../../security/ModelEgressAuthority';
import { SecretsManager } from '../../secrets/SecretsManager';
import commands from './commands.json';
import {
  DEFAULT_MAX_OUTPUT_TOKENS, QUALIFICATION_EFFORTS, QUALIFICATION_MODEL, QualificationEgressBlocked,
  runResponsesQualification, type QualificationEffort,
} from './probe';

// Set only by the local staging script. A stage without a separately approved route card is preflight-only.
declare const __RESPONSES_QUALIFICATION_CARD__: unknown;
const endpoints: Readonly<Record<string, string>> = Object.freeze({
  unode: UNODE_DEFAULT_BASE_URL,
  openai: OPENAI_COMPAT_DEFAULT_BASE_URL,
});

function readCard(value: unknown, route: { connectionId: string; profileRevision: number; endpointBase: string }) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const card = value as Record<string, unknown>;
  if (card.connectionId !== route.connectionId || card.profileRevision !== route.profileRevision
    || card.endpointBase !== route.endpointBase || card.model !== QUALIFICATION_MODEL
    || !reference(card.id) || !reference(card.review) || !reference(card.ownerApproval)) return undefined;
  const requestedEfforts = card.efforts === undefined ? ['medium'] : card.efforts;
  if (!Array.isArray(requestedEfforts)) return undefined;
  const efforts: unknown[] = [...requestedEfforts];
  if (!efforts.length
    || !efforts.every((value): value is QualificationEffort => QUALIFICATION_EFFORTS.some(effort => effort === value))
    || new Set(efforts).size !== efforts.length || card.maxRequests !== 2 * efforts.length) return undefined;
  const cap = card.maxOutputTokens;
  if (typeof cap !== 'number' || !Number.isSafeInteger(cap) || cap < 1 || cap > DEFAULT_MAX_OUTPUT_TOKENS
    || (cap !== DEFAULT_MAX_OUTPUT_TOKENS && !reference(card.capEvidence))) return undefined;
  return {
    id: card.id, review: card.review, ownerApproval: card.ownerApproval, maxOutputTokens: cap,
    efforts, maxRequests: card.maxRequests, recordRequestIds: card.recordRequestIds === true,
  };
}

function reference(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:/#-]{0,127}$/.test(value);
}

export function activate(context: vscode.ExtensionContext): void {
  if (context.extensionMode !== vscode.ExtensionMode.Development) return;
  const credentials = new SecretsManager(context.secrets);
  let running = false;
  let spent = false;
  const blocked = (reason: string) => {
    void vscode.window.showWarningMessage(`Responses qualification blocked. ${reason}`);
  };
  for (const { route: connectionId, command } of commands) {
    context.subscriptions.push(vscode.commands.registerCommand(command, async (...args: unknown[]) => {
      // VS Code does not supply caller provenance for a zero-argument command. Only its native
      // confirmation can authorize a request, and the command accepts no external inputs.
      if (args.length > 0) return;
      if (running) return blocked('A qualification is already in progress.');
      running = true;
      try {
        const route = routeForConnectionId(connectionId, QUALIFICATION_MODEL);
        const profile = captureActiveConnectionProfile(route);
        const endpointBase = resolveOpenAICompatBaseUrl(route);
        const secretName = apiKeySecretNameForRoute(route);
        if (route.connectionId !== connectionId || route.modelId !== QUALIFICATION_MODEL
          || profile.connectionId !== connectionId || endpointBase !== endpoints[connectionId]
          || profile.endpointBase !== endpointBase || !secretName || secretName !== profile.apiKeySecretName) {
          return blocked('The configured connection does not match the fixed route.');
        }
        const endpoint = `${endpointBase}/responses`;
        const destination = canonicalDestination(endpoint)?.destination;
        if (!destination) return blocked('The configured connection does not match the fixed route.');
        const hasEgress = () => {
          const grants = new ConsentGrantRegistry();
          grants.restore('model', context.globalState.get(EGRESS_CONSENT_KEY));
          const declines = new ConsentDeclines();
          declines.restore(context.globalState.get(EGRESS_CONSENT_DECLINES_KEY));
          return grants.hasModel(connectionId, destination, profile.revision)
            && !declines.has(modelDeclineKey(connectionId, destination));
        };
        const readKey = async () => {
          try {
            const key = await credentials.get(secretName);
            return key?.trim() ? key : undefined;
          } catch {
            return undefined;
          }
        };
        const key = await readKey();
        if (!key) return blocked('This VS Code profile has no accessible API key for the fixed connection.');
        if (!hasEgress()) return blocked('This connection has no current model egress grant in this VS Code profile.');
        const card = readCard(
          typeof __RESPONSES_QUALIFICATION_CARD__ === 'undefined' ? undefined : __RESPONSES_QUALIFICATION_CARD__,
          { connectionId, profileRevision: profile.revision, endpointBase },
        );
        if (!card) return blocked('Stage the reviewed route card with its Owner-approved paid scope, then reopen the Development Host.');
        if (spent) return blocked('This Development Host has already used its staged qualification attempt.');
        const confirm = 'Run qualification';
        const choice = await vscode.window.showWarningMessage(
          `Run the approved Responses qualification for ${connectionId} and ${QUALIFICATION_MODEL}?`,
          {
            modal: true,
            detail: [
              endpoint,
              `Card ${card.id} · Review ${card.review} · Owner approval ${card.ownerApproval}`,
              `Reasoning efforts in order: ${card.efforts.join(', ')}.`,
              `Up to ${card.maxRequests} billable synthetic requests total with a cap of ${card.maxOutputTokens} output tokens each.`,
              'Confirm that this card still has its approved budget. No workspace content is sent.',
            ].join('\n'),
          },
          'Do not send', confirm,
        );
        if (choice !== confirm) return;
        const receipt = await runResponsesQualification(
          { connectionId, profileRevision: profile.revision, endpoint }, card, key,
          async () => {
            if (await readKey() !== key) throw new QualificationEgressBlocked('The configured API key changed or became inaccessible.');
            if (!hasEgress()) throw new QualificationEgressBlocked('The model egress grant is no longer current.');
            spent = true;
          },
        );
        if (receipt.blockedReason) {
          blocked(receipt.blockedReason);
          if (!receipt.efforts.some(result => result.attempts.length > 0)) return;
        }
        const result = `Responses qualification ${receipt.outcome}.`;
        void vscode.window.showInformationMessage(result, 'View receipt').then(selection => {
          if (selection === 'View receipt') {
            void vscode.window.showInformationMessage('Responses qualification receipt', {
              modal: true,
              detail: JSON.stringify({ card: card.id, ...receipt }, null, 2),
            });
          }
        });
        return receipt;
      } catch {
        return blocked('The fixed route or local preflight could not be verified.');
      } finally {
        running = false;
      }
    }));
  }
}
