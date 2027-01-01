import * as path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { globalInstallNote, recognizeGlobalInstalls, type GlobalInstallContext } from '../GlobalInstallRecognition';
import { BASH_SHELL, CMD_SHELL, PWSH_SHELL, WINDOWS_POWERSHELL_SHELL } from './shellFixtures';

/* A project folder held only in memory: the recognition reads package.json, installed package manifests and
 * pyvenv.cfg through the injected reader, so no case depends on the machine. */
const ROOT = path.resolve(path.sep, 'work', 'project');
const files = new Map<string, string>([
  [path.join(ROOT, 'package.json'), JSON.stringify({
    name: 'fixture', dependencies: { lodash: '^4' }, devDependencies: { typescript: '^5', '@playwright/test': '^1', vitest: '^4' },
  })],
  [path.join(ROOT, 'node_modules', 'typescript', 'package.json'), JSON.stringify({ name: 'typescript', bin: { tsc: './bin/tsc', tsserver: './bin/tsserver' } })],
  [path.join(ROOT, 'node_modules', 'vitest', 'package.json'), JSON.stringify({ name: 'vitest', bin: './vitest.mjs' })],
  [path.join(ROOT, 'node_modules', '@playwright', 'test', 'package.json'), JSON.stringify({ name: '@playwright/test', bin: { playwright: 'cli.js' } })],
  [path.join(ROOT, 'pyenvs', 'tools', 'pyvenv.cfg'), 'home = /usr/bin\n'],
]);
const context: GlobalInstallContext = {
  cwd: ROOT, roots: [ROOT], platform: process.platform,
  readFile: async (file) => files.get(path.resolve(file)),
};
const families = async (command: string, shell = BASH_SHELL, extra: Partial<GlobalInstallContext> = {}) =>
  (await recognizeGlobalInstalls(command, shell, { ...context, ...extra })).map((install) => install.family);

describe('P5 native host package managers', () => {
  const cases = [
    ['darwin', 'brew install jq', 'brew info install'],
    ['darwin', 'sudo /opt/local/bin/port -v install jq', 'port search jq'],
    ['linux', 'sudo apt install jq', 'apt list --installed'],
    ['linux', 'sudo -H apt-get -y install jq', 'apt-get --version'],
    ['linux', 'dnf --releasever=40 install jq', 'dnf info install'],
    ['linux', 'sudo -u root yum install jq', 'yum list jq'],
    ['linux', 'zypper --non-interactive in jq', 'zypper search jq'],
    ['linux', 'sudo pacman -Syu jq', 'pacman -Ss jq'],
    ['linux', 'apk add jq', 'apk info jq'],
    ['linux', 'sudo snap install jq', 'snap list'],
    ['linux', 'flatpak --user install flathub org.example.App', 'flatpak search App'],
  ] as const;
  it.each(cases)('%s: %s, not %s', async (platform, install, query) => {
    const extra = { platform, cwd: '/work/project', roots: ['/work/project'] };
    expect(await families(install, BASH_SHELL, extra)).toEqual(['system-package-manager']);
    expect(await families(query, BASH_SHELL, extra)).toEqual([]);
    expect(await families(install, BASH_SHELL, { platform: 'win32' })).toEqual([]);
    expect(await families('npm install lodash', BASH_SHELL, extra)).toEqual([]);
  });
  it.each(['pacman -Sy', 'pacman -Si jq', 'pacman -Sw jq', 'apt-get -s install jq',
    'dnf --installroot /work/project/image install jq', 'apk --root ./image add jq'])('leaves %s alone', async command => {
    expect(await families(command, BASH_SHELL, { platform: 'linux', cwd: '/work/project', roots: ['/work/project'] })).toEqual([]);
  });
});

describe('installs outside the project that the host recognises', () => {
  it.each([
    ['npm install -g typescript', 'package-manager-global'],
    ['npm i --global @anthropic-ai/claude-code', 'package-manager-global'],
    ['npm add -g cowsay', 'package-manager-global'],
    ['npm -g install cowsay', 'package-manager-global'],
    ['npm install --location=global cowsay', 'package-manager-global'],
    ['pnpm add -g cowsay', 'package-manager-global'],
    ['pnpm install --global cowsay', 'package-manager-global'],
    ['yarn global add cowsay', 'package-manager-global'],
    ['npx playwright install', 'playwright-browsers'],
    ['npx -y playwright install chromium', 'playwright-browsers'],
    ['npx @playwright/test install', 'playwright-browsers'],
    ['npm exec playwright install', 'playwright-browsers'],
    ['pnpm exec playwright install --with-deps', 'playwright-browsers'],
    ['python -m playwright install', 'playwright-browsers'],
    ['python3 -m playwright install firefox', 'playwright-browsers'],
    ['playwright install', 'playwright-browsers'],
    ['npx playwright install-deps', 'system-package-manager'],
    ['winget install Git.Git', 'system-package-manager'],
    ['choco install nodejs', 'system-package-manager'],
    ['scoop install gh', 'system-package-manager'],
    ['pip install requests', 'pip-outside-venv'],
    ['pip3 install --user requests', 'pip-outside-venv'],
    ['pip3.12 install requests', 'pip-outside-venv'],
    ['python -m pip install requests', 'pip-outside-venv'],
    ['py -m pip install -r requirements.txt', 'pip-outside-venv'],
    ['/usr/bin/pip install requests', 'pip-outside-venv'],
    ['pip install --target /opt/libs requests', 'pip-outside-venv'],
    ['npx cowsay hello', 'npx-undeclared'],
    ['npx -y create-vite@latest app', 'npx-undeclared'],
    ['npx eslint@8 .', 'npx-undeclared'],
    ['npx -p cowsay cowsay hi', 'npx-undeclared'],
    ['npx -c "cowsay hi"', 'npx-undeclared'],
    ['npx github:user/tool', 'npx-undeclared'],
    ['npm exec -- cowsay hi', 'npx-undeclared'],
    ['npm x cowsay', 'npx-undeclared'],
  ])('%s', async (command, family) => {
    expect(await families(command)).toEqual([family]);
  });

  it('reads the Windows shells too: an executable suffix, cmd.exe and PowerShell', async () => {
    expect(await families('npm.cmd install -g cowsay', CMD_SHELL)).toEqual(['package-manager-global']);
    expect(await families('winget.exe install Git.Git', WINDOWS_POWERSHELL_SHELL)).toEqual(['system-package-manager']);
    expect(await families('choco install nodejs -y', PWSH_SHELL)).toEqual(['system-package-manager']);
  });

  it('recognizes a global install following a PowerShell single here-string', async () => {
    for (const quote of ['\u2018', '\u2019', '\u201a', '\u201b']) {
      for (const eol of ['\n', '\r\n', '\r']) {
        const following = 'npm install --global fixture-package';
        const after = ["@'", "A literal note with apostrophes and a reference to 'npm install'.", quote + '@', following].join(eol);
        expect(await families(after, WINDOWS_POWERSHELL_SHELL)).toEqual(['package-manager-global']);
        const before = ['@' + quote, 'literal note', "'@", following].join(eol);
        expect(await families(before, PWSH_SHELL)).toEqual(['package-manager-global']);
        const literal = ['@' + quote, "A literal note with 'quoted words'.", following, quote + '@'].join(eol);
        expect(await families(literal, PWSH_SHELL)).toEqual([]);
      }
    }
  });
});

describe('project-local and ordinary commands that it leaves alone', () => {
  it('recognises offline npm exec with installation declined as a tool invocation', async () => {
    expect(await families('npm exec --offline --no -- local-check --fix')).toEqual([]);
    expect(await families('npm exec --offline --no -- playwright install')).toEqual(['playwright-browsers']);
  });

  it.each([
    ['npm exec --offline --no cowsay --offline=false --yes', 'npx-undeclared'],
    ['npm exec --offline --no cowsay --no-offline --yes', 'npx-undeclared'],
    ['npm exec --offline --no -- npm install -g x', 'package-manager-global'],
  ])('still recognizes the install in %s', async (command, family) => {
    expect(await families(command)).toEqual([family]);
  });

  it('treats a quoted Bash heredoc written to a Markdown file as data', async () => {
    const command = ["cat > report.md <<'REPORT'", 'Commands mentioned in the report:',
      'npm install -g example-tool', 'REPORT'].join('\n');
    expect(await families(command)).toEqual([]);
    expect(await families(command + '\nnpm install -g example-tool')).toEqual(['package-manager-global']);
  });

  const install = 'npm install -g example-tool';
  const write = "cat >> a.md <<'E'";
  it.each([
    ['cd /work && ' + write, install, 'E'],
    ['cd /work', write, install, 'E'],
    ["cat >> C:/work/a.md <<'E'", install, 'E'],
    [write, install, 'E', 'cat << "F" > b.md', install, 'F'],
  ])('leaves literal documentation to the normal command gate (%j)', async (...lines) => {
    expect(await families(lines.join('\n'))).toEqual([]);
  });

  it.each([
    { label: 'an install before the write', lines: [install, write, install, 'E'] },
    { label: 'an install on the heredoc header', lines: [write + ' && ' + install, install, 'E'] },
    { label: 'an install after the write', lines: [write, 'text', 'E', install] },
    { label: 'a document that Bash runs', lines: [write, install, 'E', 'bash a.md'] },
    { label: 'a document named with quoted word fragments', lines: [write, install, 'E', "bash a'.md'"] },
    { label: 'a sourced document', lines: [write, install, 'E', '. ./a.md'] },
    { label: 'a document run by an inline shell', lines: [write, install, 'E', 'bash -c "bash ./a.md"'] },
  ])('still scans $label', async ({ lines }) => {
    expect(await families(lines.join('\n'))).toEqual(['package-manager-global']);
  });

  it.each([
    'npm install',
    'npm install lodash',
    'npm install -D vitest',
    'npm ci',
    'npm run build',
    'npm test',
    'pnpm add zod',
    'yarn add zod',
    'npx tsc --noEmit',
    'npx vitest run',
    'npx typescript --version',
    'npx playwright test',
    'npx ./scripts/local-tool.js',
    'pnpm exec playwright test',
    'pip install --target ./vendor requests',
    'pip install -t vendor requests',
    'python -m venv .venv',
    '.venv/bin/pip install requests',
    '.venv/bin/python -m pip install -r requirements.txt',
    'venv\\Scripts\\pip.exe install requests',
    'pyenvs/tools/bin/pip install requests',
    'python -m venv .venv && .venv/bin/pip install requests',
    'source .venv/bin/activate && pip install requests',
    'pip list',
    'pip download requests',
    'winget list',
    'scoop search gh',
    'echo npm install -g cowsay',
    'git commit -m "npm install -g cowsay"',
  ])('%s', async (command) => {
    expect(await families(command)).toEqual([]);
  });

  // A destination the command names decides before the interpreter: a project venv's pip installs where it is told.
  it.each([
    ['.venv/bin/pip install --target ../user-site-packages requests', 'pip-outside-venv'],
    ['.venv/Scripts/pip.exe install --prefix ../global-python-prefix requests', 'pip-outside-venv'],
    ['.venv/bin/pip install --prefix=/opt/python requests', 'pip-outside-venv'],
    ['.venv/bin/pip install --root / requests', 'pip-outside-venv'],
    ['.venv/bin/pip install -t../out requests', 'pip-outside-venv'],
    ['.venv/bin/python -m pip install --user requests', 'pip-outside-venv'],
    ['pip install --target ./vendor --prefix ../elsewhere requests', 'pip-outside-venv'],
    ['PIP_TARGET=../out .venv/bin/pip install requests', 'pip-outside-venv'],
    ['source .venv/bin/activate && pip install --target ../out requests', 'pip-outside-venv'],
    ['npm install --prefix ../other lodash', 'package-manager-global'],
    ['npm --prefix ../other install lodash', 'package-manager-global'],
    ['npm ci --prefix=/srv/app', 'package-manager-global'],
    ['npm_config_prefix=../other npm install lodash', 'package-manager-global'],
    ['npm_config_global=true npm install cowsay', 'package-manager-global'],
    ['pnpm add -C ../other zod', 'package-manager-global'],
    ['pnpm install --dir ../other', 'package-manager-global'],
    ['yarn add --cwd ../other zod', 'package-manager-global'],
    ['yarn --modules-folder /srv/node_modules install', 'package-manager-global'],
  ])('a destination outside the project asks: %s', async (command, family) => {
    expect(await families(command)).toEqual([family]);
  });

  it.each([
    '.venv/bin/pip install --target ./vendor requests',
    '.venv/Scripts/pip.exe install --prefix .venv-extra requests',
    'pip install --prefix ./local requests',
    'pip install -tvendor requests',
    'npm install --prefix ./packages/a lodash',
    'npm --prefix ./packages/a run build',
    'pnpm install --dir ./packages/a',
    'yarn add --cwd ./packages/a zod',
  ])('a destination inside the project does not: %s', async (command) => {
    expect(await families(command)).toEqual([]);
  });

  it('PIP_USER sends even an activated environment\'s pip to the user site-packages', async () => {
    expect(await families('PIP_USER=1 pip install requests', BASH_SHELL, { environment: { VIRTUAL_ENV: path.join(ROOT, '.venv') } }))
      .toEqual(['pip-outside-venv']);
  });

  it('reads the pip of an activated project environment as the project\'s', async () => {
    expect(await families('pip install requests', BASH_SHELL, { environment: { VIRTUAL_ENV: path.join(ROOT, '.venv') } })).toEqual([]);
    // An environment outside the agent's folders is not the project's.
    expect(await families('pip install requests', BASH_SHELL, { environment: { VIRTUAL_ENV: path.resolve(path.sep, 'elsewhere', 'venv') } }))
      .toEqual(['pip-outside-venv']);
  });

  it('does not take a virtual environment outside the project for the project\'s', async () => {
    expect(await families(`${path.resolve(path.sep, 'opt', 'venv', 'bin', 'pip')} install requests`)).toEqual(['pip-outside-venv']);
  });

  it('asks for every npx when the project\'s package.json cannot be read', async () => {
    expect(await families('npx tsc --noEmit', BASH_SHELL, { readFile: async () => undefined })).toEqual(['npx-undeclared']);
  });

  it.each(['npx tsc', './custom-venv/bin/pip install requests', 'source ./custom-venv/bin/activate && pip install requests'])(
    'reports an incomplete check for %s when the metadata read runs out of time', async command => {
      const never = () => new Promise<string | undefined>(() => undefined);
      const onIncomplete = vi.fn();
      expect(await families(command, BASH_SHELL, { readFile: never, budgetMs: 20, onIncomplete })).toEqual([]);
      expect(onIncomplete).toHaveBeenCalledOnce();
    });
});

describe('a project folder whose name starts with two dots', () => {
  // v0.9.106 (chain on 22244944): containment is segment-aware. A child named `..cache` or `..venv` is inside the
  // project; only a real `..` segment leaves it.
  it.each([
    ['pip install --target ./..vendor requests'],
    ['pip install --prefix ..cache/py requests'],
    ['npm install --prefix ..cache lodash'],
  ])('%s stays project-local: no card', async (command) => {
    expect(await families(command)).toEqual([]);
  });

  it.each([
    ['pip install --target ../outside requests', 'pip-outside-venv'],
    ['npm install --prefix ../outside lodash', 'package-manager-global'],
  ])('%s leaves the project: one card', async (command, family) => {
    expect(await families(command)).toEqual([family]);
  });
});

describe('a command of several parts', () => {
  it.each([
    ['npm test && npm install -g cowsay', ['package-manager-global']],
    ['npm test; pip install requests', ['pip-outside-venv']],
    ['npm ci && npx playwright install && npm test', ['playwright-browsers']],
    // A pipe, a redirect or `||` puts the command outside the policy's literal reading; it is still read for installs.
    ['npm install -g cowsay | tee install.log', ['package-manager-global']],
    ['npm test || npm i -g cowsay', ['package-manager-global']],
    ['npx playwright install > out.txt 2>&1', ['playwright-browsers']],
    ['CI=1 npm install -g cowsay', ['package-manager-global']],
    ['env CI=1 pip install requests', ['pip-outside-venv']],
    ['bash -lc "npm install -g cowsay"', ['package-manager-global']],
    ['winget install Git.Git && npm install -g cowsay', ['system-package-manager', 'package-manager-global']],
  ])('%s', async (command, expected) => {
    expect(await families(command)).toEqual(expected);
  });

  it('reads a cmd.exe chain and an inline cmd /c', async () => {
    expect(await families('npm test && npm install -g cowsay', CMD_SHELL)).toEqual(['package-manager-global']);
    expect(await families('cmd /c npm install -g cowsay', PWSH_SHELL)).toEqual(['package-manager-global']);
  });
});

describe('the note on the card', () => {
  it('names the command, where it installs and the size where known', async () => {
    const installs = await recognizeGlobalInstalls('npm i -g cowsay && npx playwright install', BASH_SHELL, { ...context, platform: 'win32',
      cwd: 'C:\\work\\project', roots: ['C:\\work\\project'], readFile: async () => undefined });
    const note = globalInstallNote(installs);
    expect(note).toContain('- npm i -g cowsay\n  Installs to: npm\'s global folder');
    expect(note).toContain('Size: size unknown.');
    expect(note).toContain('- npx playwright install\n  Installs to: the Playwright browser cache in your user profile (%LOCALAPPDATA%\\ms-playwright)');
    expect(note).toContain('several hundred MB');
    expect(note).toContain('If you deny it, nothing is installed and the agent continues');
  });
});
