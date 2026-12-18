import { reportMetadataRedirect, type MetadataRedirectReporter } from '../models/MetadataRedirectNotice';
import { GatewayHtmlResponseError, parseGatewayJson } from '../backend/GatewayJsonResponse';
import { EgressNotConsentedError } from '../models/LivePriceService';
import { modelCatalogEntries, modelCatalogEntryId } from '../models/ModelCatalog';
import { resolveModelCatalogBaseUrl } from '../models/modelCatalogBaseUrl';
import { connectionProfile, ConnectionResolver } from '../routes/ConnectionRegistry';
import { reportGatewayRequestId, type GatewayResponseIdentity } from '../backend/gatewayErrorGuidance';
import type { BillingKind } from '../routes/RouteContracts';

export type ConnectionTestFetch = (
  url: string,
  init?: { headers?: Record<string, string> },
) => Promise<{ ok: boolean; status: number; text(): Promise<string> } & GatewayResponseIdentity>;

export interface ConnectionTestFailure {
  readonly billingKind: BillingKind;
  readonly reason: 'missing-key' | 'key-unreadable' | 'invalid-endpoint' | 'unreachable' | 'http' | 'invalid-response';
  readonly status?: number;
  readonly requestId?: string;
}

export interface ConnectionTestDeps {
  resolver: ConnectionResolver;
  getSecret(secretRef: string): Promise<string | undefined>;
  ensureConsent(connectionId: string, endpointBase: string): Promise<void>;
  metadataFetch: ConnectionTestFetch;
  isCurrent?: () => boolean | Promise<boolean>;
  onRedirect?: MetadataRedirectReporter;
  onFailure?: (failure: ConnectionTestFailure) => void;
}

export interface TestedConnection {
  connectionId: string;
  displayName: string;
  modelCount: number;
}

export class StaleConnectionTestError extends Error {
  constructor() { super('The connection changed during the test.'); }
}

/**
 * Run one metadata-only `/models` check against an exact registered API-key connection.
 *
 * The caller supplies only the immutable connection id. Endpoint and credential ownership are resolved
 * from the same registry profile, consent precedes the consent-gated fetch, and no secret material is
 * reflected through errors or the result.
 */
export async function testApiKeyConnection(
  connectionId: string,
  deps: ConnectionTestDeps,
): Promise<TestedConnection> {
  const profile = connectionProfile(connectionId, deps.resolver);
  if (
    !profile
    || profile.availability !== 'available'
    || profile.authKind !== 'api-key'
    || profile.catalogKind !== 'openai-models'
  ) {
    throw new Error('The selected connection cannot be tested. Refresh Settings and try again.');
  }

  const displayName = profile.presentation.displayName;
  const fail = (reason: ConnectionTestFailure['reason'], error: Error,
    http?: Pick<ConnectionTestFailure, 'status' | 'requestId'>): Error => {
    deps.onFailure?.({ billingKind: profile.billingKind, reason, ...http });
    return error;
  };
  const secretRef = profile.apiKeySecretName;
  if (!secretRef) {
    throw fail('missing-key', new Error(`Set an API key for ${displayName} before testing this connection.`));
  }

  let apiKey: string | undefined;
  try {
    apiKey = await deps.getSecret(secretRef);
  } catch (error) {
    if (error instanceof StaleConnectionTestError) throw error;
    throw fail('key-unreadable', new Error(`The stored API key for ${displayName} could not be read.`));
  }
  if (!apiKey) {
    throw fail('missing-key', new Error(`Set an API key for ${displayName} before testing this connection.`));
  }

  let endpointBase: string | undefined;
  try {
    endpointBase = resolveModelCatalogBaseUrl(profile.id, deps.resolver);
  } catch {
    throw fail('invalid-endpoint', new Error(`${displayName} has no usable model-catalog endpoint.`));
  }
  if (!endpointBase) {
    throw fail('invalid-endpoint', new Error(`${displayName} has no model-catalog endpoint.`));
  }
  if (!endpointBase.startsWith('https://')) {
    throw fail('invalid-endpoint', new Error(`${displayName} does not have a secure model-catalog endpoint.`));
  }

  const assertCurrent = async () => {
    if (deps.isCurrent && !await deps.isCurrent()) throw new StaleConnectionTestError();
    const currentKey = await deps.getSecret(secretRef);
    if (currentKey !== apiKey) {
      throw new StaleConnectionTestError();
    }
    const current = connectionProfile(connectionId, deps.resolver);
    if (current?.availability !== 'available' || current.revision !== profile.revision
      || current.apiKeySecretName !== secretRef
      || resolveModelCatalogBaseUrl(connectionId, deps.resolver) !== endpointBase) {
      throw new StaleConnectionTestError();
    }
  };
  if (deps.isCurrent) await assertCurrent();
  try {
    await deps.ensureConsent(profile.id, endpointBase);
  } catch (error) {
    if (deps.isCurrent) await assertCurrent();
    if (error instanceof EgressNotConsentedError) throw error;
    throw new Error(`Network access could not be confirmed for ${displayName}.`);
  }
  await assertCurrent();

  let response: Awaited<ReturnType<ConnectionTestFetch>>;
  const requestUrl = `${endpointBase}/models`;
  try {
    response = await deps.metadataFetch(requestUrl, {
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
    });
  } catch (error) {
    await assertCurrent();
    if (error instanceof EgressNotConsentedError) {
      throw error;
    }
    throw fail('unreachable', new Error(`The model catalog for ${displayName} could not be reached.`));
  }

  await assertCurrent();
  reportMetadataRedirect(endpointBase, response, profile.id, deps.onRedirect);
  if (!response.ok) {
    throw fail('http', new Error(`${displayName} returned HTTP ${response.status} while listing models.`), {
      status: response.status, requestId: reportGatewayRequestId(requestUrl, response, apiKey),
    });
  }

  let body: unknown;
  let bodyText: string;
  try {
    bodyText = await response.text();
  } catch {
    await assertCurrent();
    throw fail('invalid-response', new Error('The model catalog response could not be read.'));
  }
  await assertCurrent();
  try {
    body = parseGatewayJson(bodyText, endpointBase);
  } catch (error) {
    if (error instanceof GatewayHtmlResponseError) {
      throw fail('invalid-response', error);
    }
    throw fail('invalid-response', new Error(`${displayName} returned an invalid model-catalog response.`));
  }
  const entries = modelCatalogEntries(body);
  const models = new Set(entries?.map(modelCatalogEntryId).filter(id => id !== undefined));
  if (!entries || entries.length > 0 && models.size === 0) {
    throw fail('invalid-response', new Error(`${displayName} returned an unexpected model-catalog response.`));
  }

  return { connectionId: profile.id, displayName, modelCount: models.size };
}
