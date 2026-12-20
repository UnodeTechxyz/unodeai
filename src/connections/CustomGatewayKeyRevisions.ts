import { isDeepStrictEqual } from 'node:util';
import type { ConnectionResolver } from '../routes/ConnectionRegistry';
import type { ConnectionProfile } from '../routes/RouteContracts';
import type { CustomGatewayProfileV1 } from './CustomGatewayProfile';

function authority(profile: ConnectionProfile) {
  const { revision, apiKeySecretName, presentation, ...identity } = profile;
  const { displayName, ...presentationAuthority } = presentation;
  return { ...identity, presentation: presentationAuthority };
}

/** Consecutive key edits committed by this window, with one range per gateway. */
export class CustomGatewayKeyRevisions {
  private readonly edits = new Map<string, { from: number; latest: CustomGatewayProfileV1 }>();

  record(previous: CustomGatewayProfileV1, latest: CustomGatewayProfileV1): void {
    const known = this.edits.get(previous.connectionId);
    const consecutive = known?.latest.revision === previous.revision
      && known.latest.secretRef === previous.secretRef && known.latest.endpointBase === previous.endpointBase;
    this.edits.set(previous.connectionId, { from: consecutive ? known.from : previous.revision, latest });
  }

  registryForTurn(connectionId: string, bound: ConnectionResolver, live: ConnectionResolver): ConnectionResolver {
    const edit = this.edits.get(connectionId);
    if (!edit) return bound;
    const previous = bound.connectionProfile(connectionId);
    const current = live.connectionProfile(connectionId);
    if (previous && current && previous.revision >= edit.from && previous.revision < edit.latest.revision
      && current.revision === edit.latest.revision && current.apiKeySecretName === edit.latest.secretRef
      && current.presentation.endpointDefault === edit.latest.endpointBase
      && isDeepStrictEqual(authority(previous), authority(current))) return live;
    return bound;
  }
}
