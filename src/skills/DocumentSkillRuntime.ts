import type { LocalApplicationCatalog } from '../office/LocalApplicationCatalog';

/** Host wording and argument data, not a command or an execution grant. */
export async function documentSkillRuntime(platform: NodeJS.Platform,
  catalog: Pick<LocalApplicationCatalog, 'candidate'>, resolveProgram?: (command: string) => string):
  Promise<{ python: string; python_requirement: string; libreoffice: string | null; pdftoppm: string | null; next_step: string }> {
  const candidate = await catalog.candidate('libreoffice').catch(() => undefined);
  let raster: string | null = null;
  try { raster = resolveProgram?.('pdftoppm') ?? null; } catch { /* Optional, unqualified helper dependency. */ }
  return {
    python: platform === 'darwin' || platform === 'linux' ? 'python3' : 'python',
    python_requirement: 'Python 3.10 or newer',
    libreoffice: candidate?.path ?? null,
    pdftoppm: raster,
    next_step: 'Prefer export_pdf when offered; it needs no Python. Document helpers require Python 3.10 or newer. '
      + (platform === 'darwin' ? 'The built-in python3 from the Command Line Tools is 3.9 and cannot run these helpers. '
        + 'Use an installed Python 3.10 or newer (for example from python.org or Homebrew) under the existing dependency installation tiers. '
        : 'Use an installed Python 3.10 or newer under the existing dependency installation tiers. ')
      + 'For ordinary document helpers pass the absolute LibreOffice executable as --soffice argument data. '
      + (platform === 'darwin' ? 'Find the installed app in Finder > Applications (or your home Applications folder). ' : '')
      + 'If LibreOffice cannot start, open the document in LibreOffice and use File > Export as PDF; report any unverified checks.',
  };
}
