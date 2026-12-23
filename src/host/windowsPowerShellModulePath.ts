import { win32 } from 'node:path';

// Windows PowerShell can prepend shared module directories at startup. Restore the in-box path
// inside the session before the first cmdlet, using the executable's own PSHOME.
export const WINDOWS_POWERSHELL_MODULE_PATH_PREAMBLE = '$env:PSModulePath = "' + win32.join('$PSHOME', 'Modules') + '"';
