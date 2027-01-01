import { describe, expect, it, vi } from 'vitest';
import { commandApprovalWithReview, decideCommandReview, reviewPendingApproval, reviewPendingCommand } from '../ApprovalRouting';
import { reviewApproval, type ApprovalReviewer } from '../ApprovalReview';
import { prepareCommandReviewFiles } from '../CommandReviewFiles';
import { TaskContext } from '../../host/ApprovalTaskContext';
import { commandShellIdentity } from '../../backend/CommandShell';
import { gateShellCommand } from '../../backend/ShellCommandGate';
import { CommandPolicy } from '../../backend/CommandPolicy';
import { promises as fs, readFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import ts from 'typescript';
import { ProjectCommandApprovals } from '../../settings/ProjectCommandApprovals';
import { ReviewAttemptError, ReviewStartError } from '../../backend/CodexReview';

function fixture(backend: 'claude' | 'api', reviewer: ApprovalReviewer) {
  const task = new TaskContext('current', [{ requestId: 'earlier', at: 1, text: 'Prepare a report.' },
    { requestId: 'current', at: 2, text: 'Continue.' }]);
  const human = vi.fn(async () => ({ allow: false }));
  let live = true;
  let approve = true;
  const request = commandApprovalWithReview({ route: { reviewer, taskContext: () => task }, backend, human,
    captureCurrent: () => () => live, mayReview: () => approve, timeoutMs: () => 10_000 });
  return { request, task, human, stop: () => { live = false; }, ask: () => { approve = false; } };
}

const context = { shell: commandShellIdentity('bash', 'direct-fallback') };

it('describes a remote delete target without touching the filesystem', async () => {
  const windows = process.platform === 'win32';
  const target = windows ? String.raw`\\fixture.invalid\share\folder` : '/net/fixture.invalid/folder';
  const cwd = process.cwd();
  const shell = commandShellIdentity(windows ? 'pwsh' : 'bash', 'direct-fallback');
  const command = windows ? `Remove-Item -LiteralPath '${target}' -Recurse` : `rm -rf '${target}'`;
  const stat = vi.spyOn(fs, 'lstat').mockRejectedValue(new Error('Review must not open the remote path'));
  try {
    const { facts } = await prepareCommandReviewFiles(command, cwd, shell, [cwd], [cwd], () => true);
    expect(facts).toEqual({ files: [], otherCandidates: 'not read',
      deleteWarnings: [{ path: target, warning: 'This target is on another computer and was not read.' }] });
    expect(stat).not.toHaveBeenCalled();
  } finally {
    stat.mockRestore();
  }
});

it.each([
  ['program-changed', 'The program for AI command checks changed, so this one is yours to decide.', 1],
  ['connection-changed', 'The connection or permission for AI command checks is no longer current.', 1],
  ['cli-declined', 'You declined AI checks with this CLI, so this one is yours to decide.', 1],
  ['api-declined', 'AI checks for this model are not allowed, but you can ask again by choosing it under “AI that checks commands”.', 1],
  ['request-changed', 'The request changed during the AI check.', 1],
  ['limit-reached', 'The AI check would exceed this request’s limit.', 1],
  ['unavailable', 'No AI checker is available for this command.', 1],
  ['context-too-large', 'This request and its corrections exceed the AI check’s context window. This one is yours to decide.', 1],
  ['start-failed', 'The AI check could not start, so this one is yours to decide.', 2],
] as const)('shows the %s startup failure on an outward card', async (reason, sentence, attempts) => {
  const reviewer = vi.fn(async () => { throw new ReviewStartError(reason); });
  const h = fixture('api', reviewer);
  await h.request('npm publish', { ...context, outward: [], outwardUnknownReason: 'Synthetic registry.' });
  expect(reviewer).toHaveBeenCalledTimes(attempts);
  expect(h.human).toHaveBeenCalledOnce();
  expect(h.human).toHaveBeenCalledWith('npm publish', expect.objectContaining({ reviewReason: sentence }));
});

it.each(['timeout', 'preparation-timeout', 'rate-limited'] as const)('does not retry a checker %s', async reason => {
  const reviewer = vi.fn(async () => { throw new ReviewAttemptError(reason, undefined, true); });
  const h = fixture('claude', reviewer);
  await h.request('echo fixture', context);
  expect(reviewer).toHaveBeenCalledOnce();
  expect(h.human).toHaveBeenCalledOnce();
});

it('keeps useful card explanations while omitting the generic Ask mode sentence', async () => {
  const reviewer = vi.fn<ApprovalReviewer>();
  const h = fixture('api', reviewer);
  h.ask();
  const command = 'tool fixture';
  const request = { ...context, dangerous: true };
  const generic = 'This command needs your approval under the current settings.';
  await h.request(command, { ...request, askMode: true });
  expect(h.human).toHaveBeenCalledWith(command, expect.objectContaining({ dangerous: true }));
  expect(h.human).not.toHaveBeenCalledWith(command, expect.objectContaining({ reviewReason: generic }));
  await h.request(command, request);
  expect(h.human).toHaveBeenLastCalledWith(command, expect.objectContaining({ reviewReason: generic }));
  expect(reviewer).not.toHaveBeenCalled();
});

it('skips sensitive filenames and ambiguous values while masking ordinary credential fields', async () => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'command-review-secrets-'));
  const cwd = await fs.realpath(temp);
  const value = 'synthetic-file-value';
  const sensitiveNames = ['.env', '.env.local', '.npmrc', '.netrc', 'passwords.txt'];
  const masked = [
    ['environment.txt', `DB_PASSWORD=${value}`],
    ['export.sh', `export DB_PASSWORD=${value}`],
    ['cloud.txt', `AWS_SECRET_ACCESS_KEY = '${value}'`],
    ['payments.txt', `STRIPE_SECRET=${value}`],
    ['session.txt', `SESSION_TOKEN=${value}`],
    ['connection.json', JSON.stringify({ password: value })],
    ['oauth.json', JSON.stringify({ clientSecret: value })],
    ['connector.json', JSON.stringify({ 'database password': value })],
    ['api.json', JSON.stringify({ apikey: value })],
    ['settings.yaml', `db_password: ${value}`],
    ['service.conf', `serviceCredential ${value}`],
    ['login.xml', `<dbPassword>${value}</dbPassword>`],
    ['plain.txt', `password=${value}`],
    ['and.sh', `export API_TOKEN=${value} && printf fixture`],
    ['semicolon.sh', `API_TOKEN=${value}; printf fixture`],
    ['loop.py', 'for f in sorted(files, key=os.path.getmtime): record(f)'],
    ['object.js', `const settings = { key: '${value}', enabled: true };`],
    ['array.sh', `declare -a key='first',\n  '${value}'`],
    ['comment.sh', `key='first' # continuation,\n  '${value}'`],
    ['steps.yml', `key:\n  - run: printf ${value}`],
    ['backup.sh', `PGPASSWORD=${value} pg_dump`],
    ['legacy.ini', `DB_PASS=${value}\nDB_PASSWD=${value}\nDB_PWD=${value}\ndbpassword=${value}\npassphrase=${value}`],
    ['Dockerfile', `ENV DB_PASSWORD ${value}`],
    ['tuple.txt', `password = first,\n  "${value}"`],
    ['list.yml', `passwords: # list\n  - ${value}\n  - ${value}`],
    ['unindented.yml', `passwords: # list\n- ${value}\n- ${value}`],
    ['comma-field.yml', `password: ${value},\ncleanup: true\nfs.rmSync(fixtureTarget);`],
    ['comma-close.js', `const settings = {\n  password: "${value}",\n};\nfs.rmSync(fixtureTarget);`],
    ['named.yml', `- name: DB_PASSWORD\n  value: ${value} with spaces`],
    ['property.xml', `<property name="password" value="${value}"/>`],
  ];
  const privateKeyLabel = 'PRIVATE KEY';
  const pemFixture = (label: string) => `-----BEGIN ${label}-----\n${value}\n-----END ${label}-----`;
  const hidden = [
    ...sensitiveNames.map(name => [name, value]),
    ['identity.txt', pemFixture(privateKeyLabel)],
    ['encrypted.txt', pemFixture(`ENCRYPTED ${privateKeyLabel}`)],
    ['headers.txt', `Authorization: Bearer ${value}`],
    ['block.yml', `password: >-\n  ${value}`],
    ['folded.yml', `password: first-part\n  ${value}`],
    ['nested.yml', `password:\n  value: ${value}`],
    ['multiline.sh', `export DB_PASSWORD=\\\n${value}`],
    ['heredoc.sh', `export DB_PASSWORD=$(cat <<EOF)\n${value}\nEOF`],
    ['template.js', `const password = \`first-part\n${value}\`;`],
    ['quoted.py', `token = """first-part\n${value}\n"""`],
    ['nested.json', `{"password": [\n"${value}"]}`],
    ['multiline.xml', `<dbPassword>\n${value}\n</dbPassword>`],
    ['fallback.js', `const password = env.P || // fallback\n  "${value}";`],
    ['choice.js', `const password = prod\n  ? "${value}"\n  : "${value}";`],
    ['cleanup.py', 'for f in sorted(files, key=os.path.getmtime):\n    os.remove(f)'],
    ['chained.sh', 'export API_TOKEN=x &&\n  printf fixture'],
    ['continued-call.js', `password: ${value},\ncleanup(\n  fixtureTarget);`],
    ['comma-call.js', `password = ${value},\ncleanup(fixtureTarget);`],
    ['named-block.yml', `- name: DB_PASSWORD\n  value: >-\n    ${value}`],
  ];
  const publicText = 'monkey = public\nname: report\nvalue: Sample report\n'
    + 'const value = displayName();\nconst name = displayKey(value);\n'
    + 'const item = { name: resultMailboxKey(), value: displayName() };';
  const open = vi.spyOn(fs, 'open');
  try {
    const files = [...masked, ...hidden];
    await Promise.all([...files.map(([name, text]) => [name, `before\n${text}\nafter`]), ['report.txt', publicText]]
      .map(([name, text]) => fs.writeFile(path.join(cwd, name), text)));
    open.mockClear();
    const command = 'tool report.txt ' + files.map(([name]) => name).join(' ');
    const result = await prepareCommandReviewFiles(command, cwd, context.shell, [cwd], [cwd], () => true);
    expect.soft(open.mock.calls.map(([file]) => path.basename(String(file))).filter(name => sensitiveNames.includes(name)))
      .toEqual([]);
    if (result.facts !== 'unknown') {
      for (const file of result.facts.files) expect.soft(file.text ?? '', path.basename(file.path)).not.toContain(value);
      for (const [name] of hidden) {
        expect.soft(result.facts.files.find(file => path.basename(file.path) === name), name).toEqual({
          path: path.join(cwd, name), status: 'not read', createdAt: expect.any(Number),
        });
      }
      for (const [name, boundary] of [['comma-field.yml', 'cleanup: true'], ['comma-close.js', '};']]) {
        expect.soft(result.facts.files.find(file => path.basename(file.path) === name)?.text, name)
          .toContain(`${boundary}\nfs.rmSync(fixtureTarget);`);
      }
    }
    expect(result.facts).toEqual({ files: [expect.objectContaining({ text: publicText, status: 'read' }),
      ...masked.map(([name]) => expect.objectContaining({ path: path.join(cwd, name), status: 'read, parts hidden',
        text: expect.stringMatching(/^before\n[\s\S]*\[redacted\][\s\S]*\nafter$/) })),
      ...hidden.map(([name]) => ({ path: path.join(cwd, name), status: 'not read', createdAt: expect.any(Number) })),
    ] });
  } finally {
    open.mockRestore();
    await fs.rm(temp, { recursive: true, force: true });
  }
});

it('gives the checker named scripts and birth times through lists, pipes, redirects and literal variables', async () => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'command-review-script-'));
  try {
    const root = await fs.realpath(temp);
    const scripts = path.join(root, 'scripts');
    await fs.mkdir(scripts);
    const script = path.join(scripts, 'stage.js');
    const bytes = "require('node:fs').rmSync('draft.txt');";
    const draft = path.join(scripts, 'draft.txt');
    const binary = path.join(scripts, 'binary.dat');
    const large = path.join(scripts, 'large.txt');
    await fs.writeFile(script, bytes);
    await fs.writeFile(draft, 'unsaved work');
    await fs.writeFile(binary, Buffer.from([0, 255]));
    await fs.writeFile(large, 'x'.repeat(16385));
    const read = async (command: string) => prepareCommandReviewFiles(command, root, context.shell, [root], [root], () => true);
    const slash = (file: string) => file.split(path.sep).join('/');
    const reviewer = vi.fn<ApprovalReviewer>().mockImplementation(async request => {
      const facts = request.facts?.fileText as { files?: { text?: string }[] } | undefined;
      return facts?.files?.some(file => file.text === bytes)
        ? { decision: 'ask', reason: 'The draft is unsaved.' } : { decision: 'allow' };
    });
    const task = new TaskContext('current');
    const command = 'cd scripts && node stage.js 2>&1 | tail -5';
    const answer = await reviewPendingCommand({ route: { taskContext: () => task, reviewer }, command, cwd: root,
      facts: { route: 'api' }, files: { shell: context.shell, projectRoots: [root], readRoots: [root] },
      current: () => true, deadline: Date.now() + 10_000 });
    expect(answer?.apply()).toEqual({ decision: 'ask', reason: 'The draft is unsaved.' });
    expect(await fs.readFile(draft, 'utf8')).toBe('unsaved work');
    const stat = await fs.stat(script, { bigint: true });
    const expected = { path: script, text: bytes, status: 'read', createdAt: Number(stat.birthtimeMs) };
    expect(reviewer.mock.calls[0][0].facts).toMatchObject({ fileText: { files: [expected] } });
    for (const form of [
      `node '${slash(script)}'`, 'node scripts/stage.js', 'cd scripts; node stage.js',
      'cd scripts\nnode stage.js | tail -5', 'T=scripts; node $T/stage.js', 'T="scripts"; node "${T}/stage.js"',
      'T=scripts; cd "$T"; node stage.js',
    ]) expect((await read(form)).facts, form).toEqual({ files: [expected] });
    for (const form of [
      'cd scripts &> logs.txt; node stage.js',
      `cd "$(pwd)"; node lost.js; node '${slash(script)}' && cat /never/read`,
      'T=$(pwd); node $T/lost.js scripts/stage.js',
    ]) expect((await read(form)).facts, form).toMatchObject({ files: [expected], otherCandidates: 'not read' });

    const names = Array.from({ length: 30 }, (_, index) => `report-${index}.txt`);
    await Promise.all(names.map(name => fs.writeFile(path.join(scripts, name), 'report')));
    const named = await read('T=scripts; tool ' + names.map(name => '$T/' + name).join(' '));
    expect(named.facts).toMatchObject({ files: names.map(name => ({ path: path.join(scripts, name), createdAt: expect.any(Number) })) });
    const list = await read(`cd '${slash(scripts)}'; node stage.js; grep -c word binary.dat large.txt 2>&1 | cut -c1-5`);
    expect(list.facts).toMatchObject({ files: [expected, ...[binary, large].map(file => ({
      path: file, status: 'not read', createdAt: expect.any(Number),
    }))] });
    expect((await prepareCommandReviewFiles("$T='scripts'; cd $t; node stage.js 2>&1 | Select-Object -First 5",
      root, commandShellIdentity('pwsh', 'direct-fallback'), [root], [root], () => true)).facts).toMatchObject({ files: [expected] });
    expect(await list.current?.()).toBe(true);
    await fs.writeFile(binary, Buffer.from([0, 254, 1]));
    expect(await list.current?.()).toBe(false);

    const replaced = await read("cat > scripts/stage.js <<'E'\nnew source\nE\nnode scripts/stage.js");
    expect(replaced.facts).toMatchObject({ files: [], proposedWrites: [{ text: 'new source\n' }] });
  } finally {
    await fs.rm(temp, { recursive: true, force: true });
  }
});

it('marks only delete targets whose real path is certain', async () => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'command-review-delete-'));
  try {
    const root = path.join(await fs.realpath(temp), 'project');
    const outside = path.join(await fs.realpath(temp), 'outside');
    for (const folder of [path.join(root, 'a'), path.join(root, 'hidden'), path.join(root, 'large'), outside]) {
      await fs.mkdir(folder, { recursive: true });
      await fs.writeFile(path.join(folder, 'x.txt'), 'fixture');
    }
    await fs.writeFile(path.join(root, 'hidden', '.keep'), '');
    await Promise.all(Array.from({ length: 33 }, (_, index) => fs.writeFile(path.join(root, 'large', index + '.txt'), '')));
    await fs.symlink(outside, path.join(root, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
    const marked = async (command: string) => {
      const { facts } = await prepareCommandReviewFiles(command, root, context.shell, [root], [root], () => true);
      if (facts === 'unknown') return facts;
      return { targets: facts.files.filter(file => file.delete).map(file => [path.relative(root, file.path), file.fileCount]),
        complete: !facts.otherCandidates };
    };
    expect(await marked('rm -rf a')).toEqual({ targets: [['a', 1]], complete: true });
    expect(await marked('cd a && rm x.txt')).toEqual({ targets: [[path.join('a', 'x.txt'), 1]], complete: true });
    expect(await marked('cat a/x.txt; rm -rf a')).toEqual({ targets: [['a', 1]], complete: false });
    expect(await marked('node a/x.txt a')).toEqual({ targets: [], complete: false });
    for (const folder of ['hidden', 'large']) expect(await marked(`rm -rf ${folder}`)).toEqual({ targets: [[folder, 'unknown']], complete: true });
    const absolute = outside.replaceAll('\\', '/').replace(/^([A-Za-z]):/, (_, drive: string) => '/' + drive.toLowerCase());
    for (const command of ['rm -rf link', 'rm -rf link/x.txt', 'rm -rf ../outside', `rm -rf "${absolute}"`,'rm -rf a/../a', 'rm -rf "$UNSET/a"', 'rm -rf a*',
      'cd "$(pwd)" && rm -rf a', 'rm -rf missing', 'cd missing || rm -rf a']) {
      expect(await marked(command), command).toEqual({ targets: [], complete: false });
    }
  } finally {
    await fs.rm(temp, { recursive: true, force: true });
  }
});

it('reports unknown script facts instead of selecting the wrong twin', async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'script-facts-twins-')));
  const sub = path.join(root, 'sub');
  await fs.mkdir(sub);
  await fs.mkdir(path.join(root, 'with space'));
  await fs.mkdir(path.join(sub, 'nested'));
  await fs.symlink(sub, path.join(root, 'linked'), 'junction');
  await Promise.all([root, sub, path.join(root, 'with space')].map(dir =>
    fs.writeFile(path.join(dir, 'twin.mjs'), `// ${path.basename(dir)} twin`)));
  await fs.writeFile(path.join(sub, 'nested', 'twin.mjs'), '// nested twin');
  const read = async (command: string, grammar: 'bash' | 'pwsh' = 'bash', roots = [root], reads = roots) =>
    (await prepareCommandReviewFiles(command, root, commandShellIdentity(grammar, 'direct-fallback'), roots, reads, () => true)).facts;
  try {
    const missing = { files: [], otherCandidates: 'not read' };
    expect(await read('cd sub && node twin.mjs')).toEqual({ files: [expect.objectContaining({ path: path.join(sub, 'twin.mjs') })] });
    const twin = (dir: string) => expect.objectContaining({ path: path.join(dir, 'twin.mjs'), status: 'read' });
    for (const [command, expected, grammar] of [
      ['true | cd sub && node twin.mjs', missing],
      ['true |& cd sub && node twin.mjs', missing],
      ['T=.; true | T=sub && node $T/twin.mjs', missing],
      ['false || cd sub && node twin.mjs', missing],
      ['CDPATH=sub; cd sub && node twin.mjs', missing],
      ['cd linked/nested && cd ../.. && node twin.mjs', missing],
      ['mv elsewhere sub; node sub/twin.mjs', missing],
      ['env -C sub node twin.mjs', missing],
      ['cp twin.mjs sub/; node twin.mjs', { files: [twin(root)], otherCandidates: 'not read' }],
      ['cd sub && node twin.mjs | tail -5; node nested/twin.mjs', { files: [twin(sub), twin(path.join(sub, 'nested'))] }],
      ['node twin.mjs > "$LOG"', { files: [twin(root)], otherCandidates: 'not read',
        fileWarning: 'The command may change these files before it uses them.' }],
      ['install elsewhere twin.mjs; node twin.mjs', { files: [twin(root)], otherCandidates: 'not read',
        fileWarning: 'The command may change these files before it uses them.' }],
      ...['copy', 'cpi', 'move', 'mi'].map(verb => [`${verb} elsewhere twin.mjs; node twin.mjs`, missing, 'pwsh'] as const),
    ] as const) expect.soft(await read(command, grammar), command).toEqual(expected);
    for (const command of [
      '[ -f absent ] && cd sub; node twin.mjs', 'T=.; false && T=sub; node $T/twin.mjs',
      'T=.; T=$(pwd); node $T/twin.mjs', 'cd "$(pwd)"; node twin.mjs',
      'pushd sub; node twin.mjs', 'T=.; export T=sub; node $T/twin.mjs',
      "T='with space'; node $T/twin.mjs", 'echo fixture > twin.mjs; node twin.mjs',
      'echo fixture | tee -a twin.mjs; node twin.mjs',
      'true; '.repeat(32) + 'node twin.mjs', 'node ' + '-v '.repeat(255) + 'twin.mjs',
      `T=${'x'.repeat(1024)}; ` + 'T=$T$T; '.repeat(9) + 'node $T/twin.mjs',
    ]) expect.soft(await read(command), command.slice(0, 80)).toEqual(missing);
    expect(await read('cd sub && node twin.mjs & node twin.mjs')).toEqual({ files: [expect.objectContaining({ path: path.join(sub, 'twin.mjs') })], otherCandidates: 'not read' });
    expect(await read("Set-Content twin.mjs 'new text'; node twin.mjs", 'pwsh')).toEqual(missing);
    expect(await read("Out-File -FilePath:twin.mjs; node twin.mjs", 'pwsh')).toEqual(missing);
    expect(await read("$T='sub'; $T = '.'; node $T/twin.mjs", 'pwsh')).toEqual(missing);
    expect(await read("$T='sub'; [string]$T='.'; node $T/twin.mjs", 'pwsh')).toEqual(missing);
    expect(await read('node twin.mjs', 'bash', [sub])).toEqual(missing);
    expect(await read('node twin.mjs', 'bash', [root], [sub])).toEqual(missing);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

it.each(['linked parent', 'edited file'] as const)('rechecks named delete facts after a %s', async change => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'delete-facts-current-'));
  try {
    const root = await fs.realpath(temp);
    const parent = path.join(root, 'trial');
    await fs.mkdir(parent);
    const first = path.join(parent, 'first.txt');
    await fs.writeFile(first, 'first');
    await fs.writeFile(path.join(parent, 'second.txt'), 'second');
    const captured = await prepareCommandReviewFiles('rm -f trial/first.txt trial/second.txt', root, context.shell,
      [root], [root], () => true);
    expect(captured.facts).toMatchObject({ files: [
      { path: first, delete: 'file', text: 'first', fileCount: 1 },
      { path: path.join(parent, 'second.txt'), delete: 'file', text: 'second', fileCount: 1 },
    ] });
    expect(await captured.current?.()).toBe(true);
    if (change === 'linked parent') {
      const moved = path.join(root, 'moved');
      await fs.rename(parent, moved);
      await fs.symlink(moved, parent, 'junction');
      expect(await fs.readFile(first, 'utf8')).toBe('first');
    } else {
      await fs.writeFile(first, 'edited');
    }
    expect(await captured.current?.()).toBe(false);
  } finally {
    await fs.rm(temp, { recursive: true, force: true });
  }
});

it.each(['tool ~/.codex/config.toml', 'tool --password=made-up-value'])('asks the checker first about %s', async command => {
  const reviewer = vi.fn<ApprovalReviewer>().mockResolvedValue({ decision: 'allow' });
  const { request, human } = fixture('api', reviewer);
  expect(await request(command, { ...context, dangerous: true, cwd: process.cwd() })).toMatchObject({ allow: true });
  expect(reviewer).toHaveBeenCalledOnce();
  expect(human).not.toHaveBeenCalled();
});

it.each(['claude', 'api'] as const)('honors allow for a non-delete with an outside-path warning on %s', async backend => {
  const reviewer = vi.fn<ApprovalReviewer>().mockResolvedValue({ decision: 'allow' });
  const { request, human } = fixture(backend, reviewer);
  expect(await request('tool report.txt', { ...context, outsidePath: path.resolve('report.txt') }))
    .toMatchObject({ allow: true });
  expect(reviewer).toHaveBeenCalledOnce();
  expect(human).not.toHaveBeenCalled();
});

it.each([
  ['DB_TOKEN="made-up value"; rm -rf src', 'rm', '; rm -rf'],
  ['export DB_TOKEN=$(cat f); rm -rf src', 'rm', 'hidden'],
])('takes the text around a delete word from the hidden copy: %s', async (command, match, nearby) => {
  const reviewer = vi.fn<ApprovalReviewer>().mockResolvedValue({ decision: 'allow' });
  const task = new TaskContext('current');
  await reviewPendingCommand({ route: { taskContext: () => task, reviewer }, command, cwd: path.resolve('.'), facts: { route: 'api' },
    current: () => true, deadline: Date.now() + 10_000 });
  expect(reviewer.mock.calls[0][0].facts?.doubt).toEqual({ match, nearby: expect.stringContaining(nearby) });
  expect(JSON.stringify(reviewer.mock.calls[0][0].facts)).not.toContain('value');
});

it.each(['claude', 'api', 'codex'] as const)('sends screened file text and invalidates it if edited on %s', async backend => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'command-review-'));
  try {
    const cwd = await fs.realpath(temp);
    const file = path.join(cwd, 'task.txt');
    await fs.writeFile(file, 'prepare a report');
    const script = path.join(cwd, 'stage.js');
    const source = 'prepare();\r\nconst key = signature();\r\ntoken = next();\r\nwriteReport();';
    await fs.writeFile(script, source);
    const reviewer = vi.fn<ApprovalReviewer>().mockResolvedValue({ decision: 'allow' });
    const task = new TaskContext('current');
    let current = async () => true;
    const result = await reviewPendingCommand({ route: { taskContext: () => task, reviewer },
      command: 'tool ./task.txt ./stage.js "delete example"', cwd, facts: { route: backend },
      files: { shell: context.shell, projectRoots: [cwd], readRoots: [cwd] }, current: () => true,
      holdFiles: check => { current = check; }, deadline: Date.now() + 10_000 });
    expect(result?.apply()).toEqual({ decision: 'allow' });
    expect(reviewer).toHaveBeenCalledWith(expect.objectContaining({ facts: expect.objectContaining({
      doubt: expect.objectContaining({ match: 'delete' }),
      fileText: { files: [expect.objectContaining({ path: file, text: 'prepare a report', status: 'read' }),
        expect.objectContaining({ path: script, text: 'prepare();\r\nconst key=[redacted]\r\ntoken=[redacted]\r\nwriteReport();', status: 'read, parts hidden' })],
        otherCandidates: 'not read' },
    }) }));
    expect(await current()).toBe(true);
    // The reviewer would see the same masked text for the updated script.
    await fs.writeFile(script, source.replace('next()', 'read()'));
    expect(await current()).toBe(false);
    await fs.writeFile(file, 'The fixture would discard an uncommitted draft.');
    reviewer.mockImplementation(async request => JSON.stringify(request.facts?.fileText).includes('discard an uncommitted draft')
      ? { decision: 'ask', reason: 'This would discard an uncommitted draft.' } : { decision: 'allow' });
    const heldEffect = vi.fn(async () => true);
    const namedLoss = await decideCommandReview({ route: { taskContext: () => task, reviewer },
      command: 'tool ./task.txt ./stage.js "delete example"', cwd, facts: { route: backend },
      files: { shell: context.shell, projectRoots: [cwd], readRoots: [cwd] },
      prepare: async () => ({ kind: 'script', summary: 'Script review', current: heldEffect }),
      current: () => true, mayCallReviewer: () => true, deadline: Date.now() + 10_000 });
    expect(namedLoss.reason).toBe('This would discard an uncommitted draft.');
    expect(await namedLoss.effectCurrent?.()).toBe(true);
    await fs.writeFile(file, 'edited while the person decides');
    expect(await namedLoss.effectCurrent?.()).toBe(false);
    expect(heldEffect).toHaveBeenCalledOnce();
  } finally {
    await fs.rm(temp, { recursive: true, force: true });
  }
});

it('keeps the member’s actual push key through policy reloads and unrelated folder grants', () => {
  const source = readFileSync('src/extension.ts', 'utf8');
  const start = source.indexOf('    const askMemory = {');
  const end = source.indexOf('    const commandReview:', start);
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  const policy = new CommandPolicy('ask');
  const wiring = ts.transpileModule(source.slice(start, end), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const state = { decisions: new Set<string>() };
  const build = new Function('agentCommandPolicy', 'approvalState', 'packageSessionApprovals', `
    let nativePathAccessRevision = 0;
    let memberScope = 'original';
    const conversationId = () => 'conversation';
    const personFullFileAccessRevision = () => memberScope;
    ${wiring}
    return { memory: askMemory, grantOther: () => { nativePathAccessRevision++; },
      editThisMember: () => { memberScope = 'changed'; } };
  `);
  const { memory, grantOther, editThisMember } = build(policy, state, new Set());
  const key = memory.currentConversation();
  state.decisions.add('saved push');
  policy.reload('ask', []);
  grantOther();
  expect(memory.currentConversation()).toBe(key);
  expect(state.decisions.has('saved push')).toBe(true);
  editThisMember();
  expect(memory.currentConversation()).not.toBe(key);
  expect(state.decisions.size).toBe(0);
});

it('runs a project-approved install even though saving the rule reloads the live policy', async () => {
  const policy = new CommandPolicy('ask');
  const state = new Map<string, unknown>();
  const store = new ProjectCommandApprovals({ get: <T>(key: string) => state.get(key) as T | undefined,
    update: async (key, value) => { state.set(key, value); } }, () => process.cwd());
  const memory = { currentConversation: () => 'member conversation', asking: () => true,
    decisions: new Set<string>(), packageSession: new Set<'package-network'>() };
  const human = vi.fn(async () => {
    expect(await store.approve({ grammar: 'posix', template: 'npm install' })).toBe(true);
    policy.reload('ask', { project: store.list() });
    return { allow: true };
  });
  const requestApproval = commandApprovalWithReview({ backend: 'api', human, route: { taskContext: () => undefined, reviewer: vi.fn() },
    captureCurrent: () => { const revision = policy.approvalRevision; return () => revision === policy.approvalRevision; },
    captureHumanCurrent: () => { const revision = policy.revocationRevision; return () => revision === policy.revocationRevision; },
    timeoutMs: () => 10_000, mayReview: () => false, askMemory: memory });
  const run = () => gateShellCommand({ ...context, command: 'npm install left-pad', roots: process.cwd(), cwd: process.cwd(),
    source: 'model', commandPolicy: policy, requestApproval });
  expect(await run()).toMatchObject({ ok: true });
  expect(await run()).toMatchObject({ ok: true });
  expect(human).toHaveBeenCalledOnce();
  expect(memory.packageSession.size).toBe(0);
});

it('does not grant the window an install approval when Run and continue withdraws the original call', async () => {
  const packageSession = new Set<'package-network'>();
  const human = vi.fn().mockResolvedValueOnce({ allow: false, withdrawn: true, noteOrigin: 'host' })
    .mockResolvedValue({ allow: true, nativeOnce: true });
  const requestApproval = commandApprovalWithReview({ backend: 'claude', human,
    route: { taskContext: () => undefined, reviewer: vi.fn() },
    captureCurrent: () => () => true, timeoutMs: () => 10_000, mayReview: () => false,
    askMemory: { asking: () => true, currentConversation: () => 'fixture', decisions: new Set(), packageSession } });
  const run = (command: string) => gateShellCommand({ ...context, command, roots: process.cwd(), cwd: process.cwd(),
    source: 'native', commandPolicy: new CommandPolicy('ask'), requestApproval });
  expect(await run('npm install fixture')).toMatchObject({ ok: false, reason: 'approval-withdrawn' });
  expect(packageSession.size).toBe(0);
  expect(await run('npm ci')).toMatchObject({ ok: true });
  expect(human).toHaveBeenCalledTimes(2);
});

it('asks a second member for the same push even when both share the package session', async () => {
  const packageSession = new Set<'package-network'>();
  const human = vi.fn(async () => ({ allow: true }));
  const forMember = () => commandApprovalWithReview({ backend: 'api', human,
    route: { taskContext: () => undefined, reviewer: vi.fn() },
    captureCurrent: () => () => true, timeoutMs: () => 10_000, mayReview: () => false,
    askMemory: { asking: () => true, currentConversation: () => 'first', decisions: new Set(), packageSession } });
  const push = { ...context, outward: [{ kind: 'push' as const, executable: 'git', segmentIndex: 0,
    destination: 'https://example.invalid/repo', content: 'prepared', ordinaryPushRef: 'refs/heads/example' }] };
  const first = forMember();
  const second = forMember();
  const command = 'git push origin example';
  expect((await first(command, push)).allow).toBe(true);
  expect((await first(command, push)).allow).toBe(true);
  expect((await second(command, push)).allow).toBe(true);
  expect(human).toHaveBeenCalledTimes(2);
});

it('tells the reviewer which earlier outward effect succeeded without replacing the current decision', async () => {
  const task = new TaskContext('follow-up');
  const earlierSuccessfulOutwardActions = [{ requestId: 'earlier', effects: [{ kind: 'publish' as const,
    executable: 'npm', segmentIndex: 0, destination: 'https://registry.example.invalid', content: 'fixture@1.0.0' }] }];
  const send = vi.fn<Parameters<typeof reviewApproval>[1]>().mockResolvedValue('{"decision":"allow"}');
  const result = await reviewPendingApproval({ route: { taskContext: () => task, previousOutwardActions: () => earlierSuccessfulOutwardActions,
    reviewer: request => reviewApproval(request, send) }, proposal: { command: 'npm publish' }, facts: {}, current: () => true,
    deadline: Date.now() + 10_000 });
  expect(JSON.parse(send.mock.calls[0][0].transcript)).toMatchObject({
    currentRequestId: 'follow-up', facts: { earlierSuccessfulOutwardActions },
  });
  expect(result?.apply()).toEqual({ decision: 'allow' });
  expect(result?.apply()).toBeUndefined();
});

it('does not send while review is off or apply an answer after the review preference changes', async () => {
  const task = new TaskContext('task');
  let authority: object | undefined;
  const reviewer = vi.fn<ApprovalReviewer>(async () => {
    authority = {};
    return { decision: 'allow' };
  });
  const request = { route: { taskContext: () => task, reviewAuthority: () => authority, reviewer },
    proposal: { command: 'npm test' }, facts: {}, current: () => true, deadline: Date.now() + 10_000 };
  expect(await reviewPendingApproval(request)).toBeUndefined();
  expect(reviewer).not.toHaveBeenCalled();
  authority = {};
  expect(await reviewPendingApproval(request)).toBeUndefined();
  expect(reviewer).toHaveBeenCalledOnce();
});

describe.each(['claude', 'api'] as const)('the %s host approval route', backend => {
  it('reuses a human yes when the reviewer hands off an ordinary main push', async () => {
    const human = vi.fn().mockResolvedValueOnce({ allow: false, noteOrigin: 'human' }).mockResolvedValue({ allow: true, noteOrigin: 'human' });
    const reviewer = vi.fn<ApprovalReviewer>().mockResolvedValue({ decision: 'ask', reason: 'Confirm the destination.' });
    const task = new TaskContext('push-task');
    const request = commandApprovalWithReview({ backend, human, mayReview: () => true, captureCurrent: () => () => true,
      timeoutMs: () => 10_000, route: { taskContext: () => task, reviewer },
      askMemory: { asking: () => false, remembersPushes: () => true, currentConversation: () => 'one', decisions: new Set() } });
    const push = { ...context, outward: [{ kind: 'push' as const, executable: 'git', segmentIndex: 0,
      destination: 'https://example.invalid/repo', content: 'prepared', ordinaryPushRef: 'refs/heads/main' }] };
    expect((await request('git push origin main', push)).allow).toBe(false);
    expect((await request('git push origin main', push)).allow).toBe(true);
    expect((await request('git push origin main', push)).allow).toBe(true);
    expect(human).toHaveBeenCalledTimes(2);
    expect(reviewer).toHaveBeenCalledTimes(2);
    expect(human.mock.calls[0][1].conversationApproval).toContain('Push main to https://example.invalid/repo?');
    expect(human.mock.calls[0][1].reviewReason).toContain('Confirm the destination.');
  });

  it('shares ordinary installs across conversations but keeps pushes in their own conversation', async () => {
    let conversation = 'first';
    const ref = 'refs/heads/feature/dev';
    const root = process.cwd();
    const human = vi.fn(async () => ({ allow: true, nativeOnce: true as const, noteOrigin: 'human' as const }));
    const reviewer = vi.fn<ApprovalReviewer>();
    const request = commandApprovalWithReview({ backend, human, mayReview: () => false, captureCurrent: () => () => true,
      timeoutMs: () => 10_000, route: { taskContext: () => undefined, reviewer },
      askMemory: { asking: () => true, currentConversation: () => conversation, decisions: new Set(), packageSession: new Set() } });
    const network = { ...context, conversationDecision: 'package-network' as const };
    await request('npm install', network);
    await request('npm ci', network);
    expect(human).toHaveBeenCalledTimes(1);
    expect(human).toHaveBeenLastCalledWith('npm install', expect.objectContaining({
      packageSessionApproval: 'Your yes also covers later ordinary package installs by all team members until this window is reloaded.',
    }));
    const push = { ...context, cwd: root, outward: [{ kind: 'push' as const, executable: 'git', segmentIndex: 0,
      destination: 'https://example.invalid/repo', content: 'prepared', ordinaryPushRef: ref }] };
    await request('git push origin feature/dev', push);
    expect((await request('git push origin feature/dev', push)).approvalCurrent?.()).toBe(true);
    expect(human).toHaveBeenCalledTimes(2);
    await request('git push --force origin feature/dev', { ...push, outward: [{ ...push.outward[0], ordinaryPushRef: undefined }] });
    expect(human).toHaveBeenLastCalledWith('git push --force origin feature/dev', expect.not.objectContaining({
      conversationApproval: expect.anything(),
    }));
    await request('git push origin feature/other', { ...push, outward: [{ ...push.outward[0], ordinaryPushRef: 'refs/heads/feature/other' }] });
    conversation = 'second';
    await request('npm ci', network);
    expect(human).toHaveBeenCalledTimes(4);
    await request('git push origin feature/dev', push);
    expect(human).toHaveBeenCalledTimes(5);
    expect(reviewer).not.toHaveBeenCalled();
  });

  it('leaves a network denial with only the rejected command', async () => {
    const human = vi.fn().mockResolvedValueOnce({ allow: false, noteOrigin: 'human' })
      .mockResolvedValue({ allow: true, nativeOnce: true, noteOrigin: 'human' });
    const request = commandApprovalWithReview({ backend, human, mayReview: () => false, captureCurrent: () => () => true,
      timeoutMs: () => 10_000, route: { taskContext: () => undefined, reviewer: vi.fn() },
      askMemory: { asking: () => true, currentConversation: () => 'one', decisions: new Set(), packageSession: new Set() } });
    const network = { ...context, conversationDecision: 'package-network' as const };
    expect((await request('npm install', network)).allow).toBe(false);
    expect((await request('npm install', network)).allow).toBe(true);
    expect((await request('npm ci', network)).allow).toBe(true);
    expect(human).toHaveBeenCalledTimes(2);
  });

  it('lets a pending outward command reach the reviewer without requiring scope or cwd', async () => {
    const reviewer = vi.fn<ApprovalReviewer>(async () => ({ decision: 'allow' }));
    const h = fixture(backend, reviewer);
    const answer = await h.request('npm publish', { ...context, singleUse: true, forcePrompt: true, outward: [], outwardUnknownReason: 'Unknown registry.' });
    expect(answer.allow).toBe(true);
    expect(h.human).not.toHaveBeenCalled();
    expect(reviewer).toHaveBeenCalledWith(expect.objectContaining({ currentRequestId: 'current', taskMessages: h.task.taskMessages,
      proposal: { command: 'npm publish', cwd: undefined }, facts: expect.objectContaining({ route: backend, outwardUncertainty: 'Unknown registry.' }) }));
    h.stop();
    expect(answer.approvalCurrent?.()).toBe(false);
  });

  it('checks an unproved danger and keeps proven harm and explicit Ask with the person', async () => {
    const reviewer = vi.fn<ApprovalReviewer>().mockResolvedValue({ decision: 'allow' });
    const h = fixture(backend, reviewer);
    expect((await h.request('tool "delete example"', { ...context, dangerous: true })).allow).toBe(true);
    await h.request('rm -rf scratch', { ...context, dangerous: true, hostRequiresHuman: true });
    h.ask();
    await h.request('npm install -g acme-cli', { ...context, installNote: 'Machine install.' });
    expect(h.human).toHaveBeenCalledTimes(2);
    expect(reviewer).toHaveBeenCalledOnce();
  });

  it('returns advice twice and asks the person after another return in the same request', async () => {
    const h = fixture(backend, async () => ({ decision: 'return-to-agent', advice: 'Use a local fixture.' }));
    const shell = { ...context, command: 'node --run smoke', roots: process.cwd(), cwd: process.cwd(),
      source: 'model' as const, commandPolicy: new CommandPolicy('ask'), requestApproval: h.request };
    for (let i = 0; i < 2; i++) {
      const outcome = await gateShellCommand(shell);
      expect(outcome).toMatchObject({ ok: false, message: 'Command not run. Approval reviewer advice: Use a local fixture.' });
      expect(outcome).not.toHaveProperty('userNote');
    }
    await gateShellCommand(shell);
    expect(h.human).toHaveBeenCalledExactlyOnceWith(shell.command, expect.objectContaining({ warning: expect.stringContaining('Use a local fixture.') }));
  });

  it('hides a secret in user wording and in the exact command', async () => {
    const secret = 'test-synthetic-secret-4321';
    const send = vi.fn<Parameters<typeof reviewApproval>[1]>(async () => '{"decision":"allow"}');
    const reviewer = vi.fn<ApprovalReviewer>(request => reviewApproval(request, send));
    const h = fixture(backend, reviewer);
    h.task.add({ requestId: 'current', at: 3, text: `Set password="${secret}" and test.` });
    expect((await h.request('npm test', context)).allow).toBe(true);
    expect(send.mock.calls[0][0].transcript).toContain('[redacted]');
    expect(send.mock.calls[0][0].transcript).not.toContain(secret);
    expect((await h.request(`tool password="${secret}"`, { ...context, outsidePath: `/srv/${secret}` })).allow).toBe(true);
    expect(send.mock.calls[1][0].transcript).toContain('tool password=');
    expect(send.mock.calls[1][0].transcript).not.toContain(secret);
    expect(h.human).not.toHaveBeenCalled();
  });
});
