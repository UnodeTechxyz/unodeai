import { handoffDigest, type HandoffIdentity } from '../history/HandoffRecords';

export function resolveHandoffIdentity(backend: HandoffIdentity['backend'], connectionId: string, endpoint: string | null): HandoffIdentity {
  // D3: the CLI owns its endpoint; even an App Server observation is not host egress authority.
  if (backend !== 'openai-compat') {
    return { backend, connectionId, destination: handoffDigest(JSON.stringify([backend, connectionId, 'native-cli-configured'])), account: 'native-unobservable' };
  }
  const account = 'unavailable';
  return { backend, connectionId, destination: handoffDigest(JSON.stringify([backend, connectionId, endpoint, null, account])), account };
}

export function handoffNeedsChoice(source: HandoffIdentity | null, target: HandoffIdentity): boolean {
  if (!source) return true;
  if (source.backend === target.backend && source.connectionId === target.connectionId && source.destination === target.destination && source.account === target.account) return false;
  // Neither direction of a changed native connection can establish endpoint equality.
  if (source.account === 'native-unobservable' || target.account === 'native-unobservable') return true;
  return source.backend !== target.backend || source.connectionId !== target.connectionId || source.destination !== target.destination || source.account !== target.account;
}

export function nativeHandoffDestinationLine(connectionLabel: string): string {
  return `Destination: ${connectionLabel} - the endpoint is set by that CLI's own configuration; UnodeAi cannot observe it.`;
}
