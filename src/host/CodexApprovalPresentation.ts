import type { CodexApprovalRequest } from '../backend/CodexBackend';
import type { ApprovalRequest } from '../views/approvals';
import { CODEX_COMMAND_CARD_WARNING, codexProgramLabel } from '../backend/codexCrossing';
import { redactDiagnosticText } from '../security/diagnosticRedaction';

const LOCAL_EFFECT_SUMMARIES = {
  Read: 'Reads file information in an approved folder.',
  Write: 'Writes a file in an approved folder.',
  Delete: 'Deletes files in an approved folder.',
};

function describeCommand(request: CodexApprovalRequest): NonNullable<ApprovalRequest['codexCommand']> {
  const evidence = request.sandboxDiagnostic;
  const networkOff = evidence?.networkRequested === true && evidence.network === 'off';
  const origin = evidence?.origin;
  const reason = origin === 'same-attempt-failure'
    ? 'This command previously failed inside the sandbox. The cause is unknown.'
    : origin === 'requested-before-failure'
      ? 'Codex asked before UnodeAi saw a sandbox failure.'
      : 'UnodeAi couldn’t verify why Codex asked.';
  const workingDirectory = request.workingDirectory && request.workingDirectory.length <= 1000
    && !/[\x00-\x1f\x7f]/.test(request.workingDirectory) ? redactDiagnosticText(request.workingDirectory) : undefined;
  const purpose = request.statedPurpose && redactDiagnosticText(request.statedPurpose.trim()).slice(0, 400);
  const named = (request.namedPaths ?? []).slice(0, 8).map(target => redactDiagnosticText(target).slice(0, 240));
  const writes = (request.reviewWriteLocations ?? []).map(target => redactDiagnosticText(target));
  const locations = [
    named.length ? `Locations named in the command: ${named.join(', ')}.` : '',
    writes.length ? `Write locations named by the reviewer: ${writes.join(', ')}.` : '',
  ].filter(Boolean);
  return {
    summary: evidence?.localMetadataRead === true
      ? 'Reads file information in this folder.'
      : purpose ? `Stated purpose: ${purpose}` : 'UnodeAi couldn’t verify what this command does. Check the command below before allowing it.',
    ...(request.provenLocalEffect ? { summary: LOCAL_EFFECT_SUMMARIES[request.provenLocalEffect] } : {}),
    ...(request.siteReadHost ? { summary: 'Can read ' + request.siteReadHost + ' through UnodeAi without running the command.' } : {}),
    ...(request.deleteSummary ? { summary: redactDiagnosticText(request.deleteSummary), foldCommand: true as const } : {}),
    crossing: 'Codex asked to run outside its sandbox.' + (networkOff ? '\nSandbox network is off.' : ''),
    help: `The sandbox limits what Codex can access. ${reason}`,
    ...(locations.length ? { locations } : {}),
    ...(workingDirectory ? { workingDirectory } : {}),
  };
}

/** Keep the command and host shell fact separate from model-authored justification. */
export function codexApprovalPresentation(
  agentName: string,
  request: CodexApprovalRequest,
  origin: { agentId?: string; sessionId?: string },
): Omit<ApprovalRequest, 'id'> {
  return request.kind === 'command'
    ? {
        kind: 'command', agentName,
        // Never promote detail (which includes the model's reason) into command or shell identity.
        command: request.command || '',
        shellLabel: request.shellLabel || 'Codex provider shell (unverified)',
        codexCommand: describeCommand(request),
        // v0.9.102: a Codex command card is always a crossing of its sandbox; it says so, and says what is kept.
        warning: [request.reviewReason && redactDiagnosticText(request.reviewReason), CODEX_COMMAND_CARD_WARNING].filter(Boolean).join('\n\n'),
        ...(request.conversationApproval ? { conversationApproval: redactDiagnosticText(request.conversationApproval) } : {}),
        ...(request.packageSessionApproval ? { packageSessionApproval: request.packageSessionApproval } : {}),
        // The card's events name the program from the closed list only, never the command or its targets.
        recordTarget: `Codex command (${codexProgramLabel(request.command || '')})`,
        ...(request.grantFolder ? { codexGrantFolder: request.grantFolder } : {}),
        ...(request.offerNetwork ? { codexAllowNetwork: true } : {}),
        ...(request.commandRules ? { codexCommandRules: request.commandRules } : {}),
        ...(request.siteReadHost ? { codexSiteRead: request.siteReadHost } : {}),
        singleUseOnly: true, ...origin,
      }
    : request.kind === 'computer-use' && request.computerUse
      ? {
          // v0.9.105 (D5-1): Codex's own question, with only the lasting choices Codex offered.
          kind: 'tool', agentName, toolName: request.title, toolDetail: request.detail,
          codexComputerUse: { app: request.computerUse.app, persist: [...request.computerUse.persist] },
          singleUseOnly: true, ...origin,
        }
      : {
          kind: 'tool', agentName, toolName: request.title, toolDetail: request.detail,
          singleUseOnly: true, approveAnyway: request.approveAnyway === true, ...origin,
        };
}
