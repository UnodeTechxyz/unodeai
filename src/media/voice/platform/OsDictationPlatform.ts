/** Host-only hint: no synthetic input or OS setting changes. */
export function osDictationHint(platform = process.platform, localDesktop = true): { supported: boolean; message: string } {
  if (!localDesktop) return { supported: false, message: 'OS dictation requires a local desktop.' };
  return platform === 'win32'
    ? { supported: true, message: 'Press Win+H to dictate' }
    : { supported: false, message: 'OS dictation not supported on this platform.' };
}
