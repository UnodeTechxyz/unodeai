import { describe, expect, it } from 'vitest';
import { hideNamedValues, prepareApprovalReviewPayload } from '../ApprovalReview';

/** `plain`: the value ends where its word or its quote ends, so the command behind it must stay visible. */
type Form = { text: string; as: 'command' | 'file'; plain: boolean };

const secret = 'qz7Vw';
const marker = 'marker-command --flag';
const run = '$(marker-substitution x)';

const names = ['DB_PASSWORD', 'APP_API_KEY', 'serviceApiKey', 'GH_TOKEN', 'MY_ACCESS_TOKEN', 'client-secret', 'X_AUTHORIZATION',
  'DB_PASSWORD2', 'nextToken', 'PASSWORD', 'token'];
const separators = ['=', ' = ', ':', ': '];
const quotes = ['', '"', "'"];
const values = [secret, ` ${secret}`, `${secret} ${secret}`, `${secret} `, `  ${secret};${secret} | ${secret} `, `${secret}\n ${secret} `];

/** One quoted or bare word, with a substitution inside where the shell runs it. */
const word = (quote: string, value: string, runs: boolean) => quote + (quote ? value : value.replace(/[\s;|]/g, '')) + (runs ? run : '') + quote;

function* forms(): Generator<Form> {
  for (const name of names) for (const separator of separators) for (const quote of quotes) for (const value of quote ? values : values.slice(0, 1))
    for (const runs of quote === "'" ? [false] : [false, true]) {
      const written = `${name}${separator}${word(quote, value, runs)}`;
      const quotedName = `${name}'${separator}${word(quote, value, runs)}`;
      const form = (text: string, plain = !runs, as: Form['as'] = 'command') => ({ text, plain, as });
      yield form(`${written}; ${marker}`);
      yield form(`${written} ${marker}`);
      yield form(`export ${written} && ${marker}`);
      yield form(`echo 'it' "x" ${written} | ${marker}`);
      yield form(`tool '${quotedName}; ${marker}`);
      const inside = written.replaceAll('"', '\\"').replaceAll('$(', '\\$(');
      yield form(`sh -c "${inside}; ${marker}"`, !runs && quote !== '"');
      yield form(`sh -c "${inside}"; ${marker}`, false);
      for (const nested of [`'\\''`, `'"'"'`]) {
        yield form(`sh -c '${written.replaceAll("'", nested)}; ${marker}'`, !runs && quote !== "'");
        yield form(`rg -F '${written.replaceAll("'", nested)}' src && ${marker}`, false);
      }
      yield form(`rg "${inside}" src; ${marker}`, false);
      yield form(`rg "${name}${separator.trimEnd()}" src; X_TOKEN=${word(quote, value, runs)} ${marker}`, false);
      if (/^\w+$/.test(name)) for (const variable of [`$${name}`, `$env:${name}`]) {
        const assigned = `${variable}${separator.includes('=') ? separator : ' = '}`;
        yield form(`${assigned}${word(quote, value, runs)}; ${marker}`);
        yield form(`${assigned}"a\`"${value}"; ${marker}`, false);
      }
      yield form(`X_${name}=a"${value}"'${value}'; ${marker}`, false);
      yield form(`X_${name}=$OTHER"${value}"; ${marker}`, false);
      yield form(`set X_${name}=${secret} ${secret}& ${marker}`, false);
      yield form(`curl -d '{"${name}"${separator.replace('=', ':')}"${value}", "a": 1}' x.example; ${marker}`, true);
      yield form(`{"${name}"${separator.replace('=', ':')}${word('"', value, runs)}}\n${marker}`, true, 'file');
      const json = `[{"${name}":${JSON.stringify(value + (runs ? run : ''))},"a":"${marker}"}]`;
      yield form(json, true, 'file');
      yield form(`curl -d '${json}' x.example; ${marker}`, true);
      if (!value.includes('\n')) yield form(`curl -d "{\\"${name}\\":\\"${value}\\"}" x.example; ${marker}`, true);
      yield form(`# don't use this\n${written}\n${marker}`, true, 'file');
    }
}

const all = [...forms()];
const seen = ({ text, as }: Form) => prepareApprovalReviewPayload(as === 'command'
  ? { proposal: { command: text }, taskMessages: [] } : { proposal: { command: 'node a.mjs' }, facts: { fileText: text }, taskMessages: [] });

function fault(form: Form): string | undefined {
  const payload = seen(form);
  if (payload === undefined) return 'not sent';
  if (payload.includes(secret)) return 'the value reaches the AI';
  return form.plain && !payload.includes(marker) ? 'the command behind a plain value is hidden' : undefined;
}

describe('the copy for the checking AI', () => {
  it('sends every command, hides every value and shows what stands behind a plain one', () => {
    const faults = all.flatMap(form => { const found = fault(form); return found ? [`${found}: ${form.text}`] : []; });
    expect(all.length).toBeGreaterThan(5_000);
    expect(faults.length, `${all.length} forms\n${faults.filter((_, index) => index % Math.ceil(faults.length / 25) === 0).join('\n')}`).toBe(0);
  });

  it.each([
    ['DB_PASSWORD=" x"; rm -rf src', 'DB_PASSWORD="[redacted]"; rm -rf src'],
    ['DB_PASSWORD=\nrm -rf src', 'DB_PASSWORD=\nrm -rf src'],
    ['X_TOKEN=$OTHER rm', 'X_TOKEN=$OTHER rm'],
    ['X_TOKEN="${OTHER}" rm', 'X_TOKEN="${OTHER}" rm'],
    ["X_TOKEN='$OTHER' rm", "X_TOKEN='[redacted]' rm"],
    ['X_TOKEN=$OTHER" x" rm\nrm b', 'X_TOKEN=[redacted:parts-hidden]\nrm b'],
    ['X_TOKEN=$(cat f) rm\nrm b', 'X_TOKEN=[redacted:parts-hidden]\nrm b'],
    ['X_TOKEN=a\\ b rm\nrm b', 'X_TOKEN=[redacted:parts-hidden]\nrm b'],
    ['X_TOKEN=\\\nx rm\nrm b', 'X_TOKEN=[redacted:parts-hidden]\nrm b'],
    ['echo ${X_TOKEN:-my secret} rm\nrm b', 'echo ${X_TOKEN:[redacted:parts-hidden]\nrm b'],
    ['set X_TOKEN=a b & del x\ndel y', 'set X_TOKEN=[redacted:parts-hidden]\ndel y'],
    ['X_TOKEN="a\nb" rm', 'X_TOKEN="[redacted]" rm'],
    ['X_TOKEN="a \\"\nb" rm\nrm b', 'X_TOKEN=[redacted:parts-hidden]\nrm b'],
    ['X_TOKEN=\\ a"\nb" rm\nrm b', 'X_TOKEN=[redacted:parts-hidden]\nrm b'],
    ['X_TOKEN="a b; rm\nrm b', 'X_TOKEN=[redacted:parts-hidden]'],
    ['X_AUTHORIZATION: Basic a', 'X_AUTHORIZATION: Basic [redacted]'],
    ["{ 'db_token' => 'a b' }", "{ 'db_token' => '[redacted]' }"],
    ['dbPassword: string = "a b"\nrm b', 'dbPassword: [redacted:parts-hidden]\nrm b'],
    ['the db_token: "a b". Go on', 'the db_token: "[redacted]". Go on'],
    ['{"db_token":"a","to":"b"}', '{"db_token":"[redacted]","to":"b"}'],
    ['{"db_token":"a\\"b\'c","to":"b"}', '{"db_token":"[redacted:parts-hidden]","to":"b"}'],
    ['{"db_token":"$(rm x)","to":"b"}', '{"db_token":"[redacted:parts-hidden]","to":"b"}'],
    ["{'db_token':'a','to':'b'}", "{'db_token':'[redacted]','to':'b'}"],
    ['curl -d "{\\"db_token\\":\\"a\\"}" b.example', 'curl -d "{\\"db_token\\":\\"[redacted]\\"}" b.example'],
    ['db_token="a","b" rm\nrm b', 'db_token=[redacted:parts-hidden]\nrm b'],
    ['DB_TOKEN=[redacted]. Go on', 'DB_TOKEN=[redacted]. Go on'],
  ])('reads %j', (text, copy) => {
    expect(hideNamedValues(text)).toBe(copy);
  });

  it('hides a field with a longer name in the proposal without asking the person', () => {
    const payload = prepareApprovalReviewPayload({ proposal: { tool: 'x', arguments: { dbPassword: secret, path: 'a' } }, taskMessages: [] });
    expect(JSON.parse(payload!).proposal).toEqual({ tool: 'x', arguments: { dbPassword: '[redacted]', path: 'a' } });
  });

  it.each([
    ["The DB_PASSWORD: it's in .env. Do not delete src.", 'The DB_PASSWORD: [redacted:parts-hidden] in .env. Do not delete src.'],
    ["Password: it's in .env. Do not delete src.", 'Password:[redacted] in .env. Do not delete src.'],
    ['Password: "sample \\"fragment". Keep src.', 'Password: [redacted]. Keep src.'],
    ['DB_PASSWORD: "sample \\"fragment". Keep src.', 'DB_PASSWORD: [redacted:parts-hidden]. Keep src.'],
    ['Password: "sample\nfragment". Keep src.', 'Password: [redacted]. Keep src.'],
    ['Password:"sample".Don\'t delete src.', 'Password:[redacted].Don\'t delete src.'],
    ['DB_PASSWORD:"sample".Don\'t delete src.', 'DB_PASSWORD:[redacted:parts-hidden].Don\'t delete src.'],
    ['DB_PASSWORD=[redacted-fixture]. Keep src.', 'DB_PASSWORD=[redacted:parts-hidden] Keep src.'],
    ['DB_PASSWORD=[redacted].). Keep src.', 'DB_PASSWORD=[redacted:parts-hidden] Keep src.'],
    ['DB_PASSWORD=[redacted]fixture. Keep src.', 'DB_PASSWORD=[redacted:parts-hidden] Keep src.'],
    ['DB_PASSWORD=[redacted secret].fixture. Keep src.', 'DB_PASSWORD=[redacted:parts-hidden] Keep src.'],
    ['DB_PASSWORD=[REDACTED SECRET].fixture. Keep src.', 'DB_PASSWORD=[redacted:parts-hidden] Keep src.'],
    ['DB_PASSWORD=[Redacted]. Keep src.', 'DB_PASSWORD=[redacted:parts-hidden] Keep src.'],
    ['The db_token:(Bearer abc). Keep src.', 'The db_token:[redacted:parts-hidden] [redacted] Keep src.'],
    ['Set DB_TOKEN="a $b" and do not delete src.', 'Set DB_TOKEN=[redacted:parts-hidden] and do not delete src.'],
    ['Set DB_TOKEN="a b" and do not delete src.', 'Set DB_TOKEN="[redacted]" and do not delete src.'],
    ["DB_TOKEN='a b', it's old. Keep src.", "DB_TOKEN='[redacted]', it's old. Keep src."],
    ['DB_TOKEN=$(cat f) is wrong. Keep src.', 'DB_TOKEN=[redacted:parts-hidden] f) is wrong. Keep src.'],
    ['The db_token is "a b". Keep src.', 'The db_token is "a b". Keep src.'],
  ])('keeps the words of the person behind a value: %j', (text, copy) => {
    const payload = prepareApprovalReviewPayload({ proposal: { command: 'rm -rf src' }, taskMessages: [{ requestId: 'r', at: 1, text }] });
    expect(JSON.parse(payload!).taskMessages[0].text).toBe(copy);
  });

  it.each(['Password: ', 'DB_SECRET=', 'the key is '])('hides a whole private key behind %j', before => {
    const text = before + '-----BEGIN PRIVATE ' + 'KEY-----\nabcq\ndefq\n-----END PRIVATE ' + 'KEY-----\nKeep src.';
    const payload = prepareApprovalReviewPayload({ proposal: { command: 'rm -rf src' }, taskMessages: [{ requestId: 'r', at: 1, text }], agentReason: text })!;
    expect(payload).not.toMatch(/abcq|defq/);
    expect(JSON.parse(payload).taskMessages[0].text).toContain('Keep src.');
    expect(JSON.parse(payload).agentReason).toContain('Keep src.');
  });

  it.each([
    `tool --password ${secret}`,
    `tool --password=${secret}`,
    `tool --password abc"${secret} ${secret}"def`,
    `tool --password 'abc'${secret}`,
    `tool --password "abc ${secret}`,
    `tool --password a\\ ${secret}`,
    `tool --password a\` ${secret}`,
    `curl -H "Authorization: Bearer ${secret}" https://x.example`,
    `curl https://person:${secret}@x.example/path`,
    `curl "https://x.example/?key=${secret}"`,
    `echo ${secret} && tool --password ${secret}`,
    `DB_PASSWORD=${secret} node a.mjs`,
  ])('hides the value of %j also in the folder, the facts, the file text and the reasons', command => {
    const payload = prepareApprovalReviewPayload({ proposal: { command, cwd: `/work/${secret}` },
      facts: { namedPaths: [`/srv/${secret}/key`], outsidePath: `/srv/${secret}`, fileText: { files: [{ text: `use ${secret} here` }] } },
      agentReason: `I sign in with ${secret}.`, taskMessages: [{ requestId: 'r', at: 1, text: `The word is ${secret}. Keep src.` }] })!;
    expect(payload).not.toContain(secret);
    expect(payload).toContain('Keep src.');
  });

  it.each(['tool --password=xy', 'tool --password "xy"', "DB_PASSWORD='xy' tool", 'DB_PASSWORD=x tool'])('hides a short value of %j elsewhere too', command => {
    const value = command.includes('xy') ? 'xy' : 'x';
    const payload = JSON.parse(prepareApprovalReviewPayload({ proposal: { command }, facts: { note: `Use ${value} here` },
      agentReason: `Use ${value} here`, taskMessages: [{ requestId: 'r', at: 1, text: `Use ${value} here` }] })!);
    expect([payload.facts.note, payload.agentReason, payload.taskMessages[0].text]).toEqual(Array(3).fill('Use [redacted] here'));
  });

  it.each([
    ["tool --password='!Made-up9'", '!Made-up9', true],
    ["tool --password '$x y'", '$x y', true],
    ["DB_PASSWORD='%a b' tool", '%a b', true],
    ["tool --password='[ab'", '[ab', true],
    ["tool --password='!'", '!', true],
    ["DB_PASSWORD='$OTHER' tool", '$OTHER', true],
    ["tool --password='!demo!'", '!demo!', true],
    ["tool --password '%demo%'", '%demo%', true],
    ['DB_PASSWORD=$OTHER tool', '$OTHER', false],
    ['tool --password "$OTHER"', '$OTHER', false],
    ['DB_PASSWORD=[redacted-fixture] tool', '[redacted-fixture]', false],
  ])('hides the value of %j elsewhere too unless it is a bare reference or a mark', (command, value, hidden) => {
    const text = `Use ${value} here`;
    const payload = JSON.parse(prepareApprovalReviewPayload({ proposal: { command }, facts: { note: text },
      agentReason: text, taskMessages: [{ requestId: 'r', at: 1, text }] })!);
    expect([payload.facts.note, payload.agentReason, payload.taskMessages[0].text]).toEqual(Array(3).fill(hidden ? 'Use [redacted] here' : text));
  });

  it('keeps a word of two characters that is only a piece of a value', () => {
    const payload = JSON.parse(prepareApprovalReviewPayload({ proposal: { command: 'tool --password "an orchard"' },
      agentReason: 'Use an orchard here', taskMessages: [{ requestId: 'r', at: 1, text: 'Use an apple here' }] })!);
    expect([payload.agentReason, payload.taskMessages[0].text]).toEqual(['Use [redacted] here', 'Use an apple here']);
  });

  it('keeps a file read that holds a value on this computer', () => {
    expect(prepareApprovalReviewPayload({ proposal: { path: `/srv/a?key=${secret}` }, taskMessages: [] })).toBeUndefined();
  });

  it('stays quick on a long command with many values', () => {
    const values = Array.from({ length: 1_200 }, (_, index) => `value${index}`);
    const command = values.map(value => `A_TOKEN=${value}`).join(' ');
    const start = performance.now();
    const payload = prepareApprovalReviewPayload({ proposal: { command }, facts: { fileText: `${marker} ${values.join(' ')}` }, taskMessages: [] });
    expect(performance.now() - start).toBeLessThan(2_000);
    expect(payload).toContain(marker);
    expect(payload).not.toMatch(/value\d/);
  });

  it('stays linear on 64 KiB of hostile text', () => {
    for (const unit of ['nextToken = a; ', 'TOKEN=', 'TOKEN="', "TOKEN='", `TOKEN="'`, 'TOKEN="\\"', 'TOKEN=\\"', 'TOKEN=\\', "TOKEN=''", 'TOKEN=${',
      '${TOKEN:-"', 'TOKEN=`', 'token1', 'secret\t\t', 'set token', 'set\t', '\\"token\\"', '${token', "TOKEN='\\''", `TOKEN="a'b" `, 'TOKEN=$x\n', '"token":"', '"token":"a",', `"token":'`, '"token":"\\"', '\\"token\\":\\"', 'token\\\\\\\\']) {
      const text = unit.repeat(Math.ceil(65_536 / unit.length));
      const times = [1, 2, 3].map(() => { const start = performance.now(); hideNamedValues(text); hideNamedValues(text, true); return performance.now() - start; });
      expect(Math.min(...times), JSON.stringify(unit)).toBeLessThan(200);
    }
  });
});
