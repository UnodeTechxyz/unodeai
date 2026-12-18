import { readFileSync, writeFileSync } from 'node:fs';
import yaml from 'js-yaml';

const form = new URL('../.github/ISSUE_TEMPLATE/bug_report.yml', import.meta.url);
const output = new URL('../src/views/reportFields.json', import.meta.url);
const fields = yaml.load(readFileSync(form, 'utf8')).body
  .filter(({ type }) => type !== 'markdown')
  .map(({ id, type, attributes: { label } }) => ({ id, type, label }));
const json = JSON.stringify(fields, null, 2) + '\n';

if (process.argv.includes('--check')) {
  if (readFileSync(output, 'utf8').replace(/\r\n/g, '\n') !== json) {
    throw new Error('Report form fields are out of date. Run node scripts/generate-report-fields.mjs.');
  }
} else {
  writeFileSync(output, json);
}
