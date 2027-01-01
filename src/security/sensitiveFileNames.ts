/** Shared with the delete guard. Readers can omit additional files without changing approval policy. */
export function isSensitiveDeleteName(name: string): boolean {
  return /^(?:\.env(?:\.|$)|credentials?|secrets?|id_(?:rsa|ed25519))|\.(?:pem|key|pfx|p12)$/i.test(name);
}
