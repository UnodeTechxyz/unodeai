import { parse } from 'node:path';
import { createFilePolicyAdapter, policyPathUnder, posixOwnershipProbe, type AdminPolicyAdapter } from './AdminPolicyAdapter';

export function linuxAdminPolicyAdapter(): AdminPolicyAdapter {
  const path = policyPathUnder('/etc');
  return createFilePolicyAdapter(path, parse(path).root, posixOwnershipProbe, true);
}
