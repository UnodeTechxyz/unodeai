import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { systemFontCandidates, fontLanguageProfile, type SystemFontCandidate } from '../../content/document/SystemFontCandidates';
import { DocumentFailure } from '../../content/document/DocumentContracts';

const MAX_ENTRIES = 4096;
const MAX_DEPTH = 4;
type Style = SystemFontCandidate['style'];
type Alias = { family: string; filename: string | RegExp; postscriptName?: string };

function aliases(platform: 'linux' | 'darwin', language: string, style: Style): Alias[] {
  const profile = fontLanguageProfile(language);
  const bold = style === 'bold';
  if (platform === 'linux') {
    const weight = bold ? 'Bold' : 'Regular';
    if (profile !== 'latin') {
      const region = { 'zh-Hans': 'SC', 'zh-Hant': 'TC', ja: 'JP', ko: 'KR' }[profile];
      return [{ family: `Noto Sans CJK ${region}`, filename: `NotoSansCJK-${weight}.ttc`, postscriptName: `NotoSansCJK${region.toLowerCase()}-${weight}` }];
    }
    return [
      { family: 'Noto Sans', filename: `NotoSans-${weight}.ttf`, postscriptName: `NotoSans-${weight}` },
      { family: 'DejaVu Sans', filename: `DejaVuSans${bold ? '-Bold' : ''}.ttf`, postscriptName: `DejaVuSans${bold ? '-Bold' : ''}` },
      { family: 'Liberation Sans', filename: `LiberationSans-${weight}.ttf`, postscriptName: `LiberationSans-${weight}` },
    ];
  }
  if (profile === 'latin') return [{ family: 'Arial', filename: bold ? 'Arial Bold.ttf' : 'Arial.ttf', postscriptName: bold ? 'Arial-BoldMT' : 'ArialMT' }];
  if (profile === 'ja') return [{ family: 'Hiragino Sans', filename: bold ? / W6\.ttc$/ : / W3\.ttc$/,
    postscriptName: bold ? 'HiraginoSans-W6' : 'HiraginoSans-W3' }];
  if (profile === 'ko') return [{ family: 'Apple SD Gothic Neo', filename: 'AppleSDGothicNeo.ttc',
    postscriptName: `AppleSDGothicNeo-${bold ? 'Bold' : 'Regular'}` }];
  const region = profile === 'zh-Hans' ? 'SC' : 'TC';
  return [
    { family: `Songti ${region}`, filename: 'Songti.ttc', postscriptName: `STSongti-${region}-${bold ? 'Bold' : 'Regular'}` },
    { family: `Heiti ${region}`, filename: `STHeiti ${bold ? 'Medium' : 'Light'}.ttc`, postscriptName: `STHeiti${region}-${bold ? 'Medium' : 'Light'}` },
  ];
}

/** Enumerate only named font roots, not arbitrary filesystem trees or fontconfig. No font bytes are read here:
 * the job broker verifies identity, budgets and authority before the worker inspects individual faces. */
function discover(roots: readonly string[]): Required<SystemFontDiscovery> {
  let entries = 0;
  let truncated = false;
  const found: string[] = [];
  function walk(directory: string, depth: number, files: string[]) {
    let dir: fs.Dir;
    try {
      if (!fs.lstatSync(directory).isDirectory()) return;
      dir = fs.opendirSync(directory);
    } catch { return; } // Missing/unreadable system or user directory.
    try {
      while (!truncated) {
        const entry = dir.readSync();
        if (!entry) break;
        if (++entries > MAX_ENTRIES) { truncated = true; break; }
        const file = path.join(directory, entry.name);
        if (entry.isDirectory() && depth < MAX_DEPTH) walk(file, depth + 1, files);
        else if (entry.isFile() && /\.(ttf|otf|ttc|otc)$/i.test(entry.name)) files.push(file);
      }
    } catch {
      // A directory may disappear or become unreadable during enumeration.
    } finally { dir.closeSync(); }
  }
  for (const root of roots) {
    if (!path.isAbsolute(root)) continue;
    const files: string[] = [];
    walk(root, 0, files);
    found.push(...files.sort());
    if (truncated) break;
  }
  return { files: [...new Set(found)], truncated };
}

/** Job-local inventory: share the total directory budget across all language/weight profiles. */
export interface SystemFontDiscovery { files?: readonly string[]; truncated?: boolean }

/** Single platform entry point for PDF generation and editing. The optional roots are for injected fixtures. */
export function platformSystemFontCandidates(language: string, style: Style,
  platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env,
  roots?: readonly string[], discovery: SystemFontDiscovery = {}): SystemFontCandidate[] {
  if (platform === 'win32') {
    const root = env.WINDIR ?? env.SystemRoot ?? env.SYSTEMROOT;
    if (!root || !path.win32.isAbsolute(root)) return [];
    return systemFontCandidates(platform, path.win32.join(root, 'Fonts'), language, style);
  }
  if (platform !== 'darwin' && platform !== 'linux') return [];
  const home = os.homedir();
  const locations = roots ?? (platform === 'darwin'
    ? ['/System/Library/Fonts', '/Library/Fonts', path.join(home, 'Library', 'Fonts')]
    : ['/usr/share/fonts', '/usr/local/share/fonts', path.join(home, '.local', 'share', 'fonts'), path.join(home, '.fonts')]);
  if (!discovery.files) Object.assign(discovery, discover(locations));
  const files = discovery.files!;
  const candidates = aliases(platform, language, style).flatMap(({ family, filename, postscriptName }) => files
    .filter(file => typeof filename === 'string' ? path.basename(file) === filename : filename.test(path.basename(file)))
    .map(file => ({ file, family, style, ...(postscriptName ? { postscriptName } : {}) })));
  if (!candidates.length && discovery.truncated) throw new DocumentFailure('font-discovery-limit');
  return candidates;
}
