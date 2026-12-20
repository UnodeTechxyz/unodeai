const LINK = /(!?)\[([^\[\]\n]*)\](?:\((?:[^()\n]|\([^()\n]*\))*\)|\[[^\[\]\n]*\])/gu;
const LINK_OR_SHORT_REFERENCE = new RegExp(`${LINK.source}|(!?)\\[([^\\[\\]]+)\\]`, 'gu');
const REFERENCE = /^ {0,3}\[([^\]]+)\]:/u;
const RULE = /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/u;

function plainLine(line: string, references: Set<string>): string {
  const withoutImages = line.replace(LINK, (match, image: string) => image ? '' : match);
  const links = withoutImages.replace(LINK_OR_SHORT_REFERENCE,
    (match, _image: string, _label: string, image?: string, label?: string) =>
      label && references.has(label.toLowerCase()) ? (image ? '' : `[${label}][]`) : match);
  const withoutLinks = links.replace(LINK, '').replace(/<?https?:\/\/[^\s<>]+>?/gu, '');
  if (/^[\s|·•,;*_~\-–—]*$/u.test(withoutLinks)) return '';
  return links.replace(LINK, (_match, _image: string, label: string) => label)
    .replace(/<(https?:\/\/[^\s<>]+)>/gu, '$1')
    .replace(/<\/?[a-z][\w-]*(?:\s[^<>]*|\/?)>/giu, '')
    .replace(/(\*{1,3})(?=\S)(.+?)(?<=\S)\1/gu, '$2')
    .replace(/(?<![a-z0-9])(_{1,3})(?=\S)(.+?)(?<=\S)\1(?![a-z0-9])/giu, '$2')
    .replace(/(`+)([^`]+)\1/gu, '$2')
    .trim();
}

/** Extract the first prose paragraph from a bounded README, without rendering Markdown or HTML. */
export function readmeDescription(text: string): string {
  const lines = text.split(/\r?\n/u);
  const references = new Set(lines.flatMap(line => {
    const match = REFERENCE.exec(line);
    return match ? [match[1].toLowerCase()] : [];
  }));
  const marker = lines[0].trimEnd();
  const metadataEnd = marker === '---' || marker === '+++'
    ? lines.findIndex((line, index) => index > 0 && (line.trim() === marker || (marker === '---' && line.trim() === '...')))
    : -1;
  // A leading thematic rule can have a second rule below the introduction.
  const metadataField = marker === '---' ? /^[\w"'\p{L}-][^:]*:(?:\s|$)/u : /^(?:[\w"'-]+\s*=|\[)/u;
  const start = metadataEnd > 0 && lines.slice(1, metadataEnd).some(line => metadataField.test(line)) ? metadataEnd + 1 : 0;
  const paragraph: string[] = [];
  let inComment = false;
  for (let index = start; index < lines.length; index++) {
    let line = lines[index].replace(/^(?: {0,3}>[ \t]?)+/u, '');
    const fence = /^ {0,3}(`{3,}|~{3,})/u.exec(line);
    if (fence && !inComment) {
      if (paragraph.length) break;
      const close = new RegExp(`^ {0,3}${fence[1][0]}{${fence[1].length},}[ \\t]*$`, 'u');
      while (++index < lines.length && !close.test(lines[index].replace(/^(?: {0,3}>[ \t]?)+/u, ''))) { /* Skip fenced code. */ }
      continue;
    }
    if (!inComment) line = line.replace(/<!--[\s\S]*?-->/gu, '');
    if (inComment) {
      const close = line.indexOf('-->');
      if (close < 0) continue;
      line = line.slice(close + 3).replace(/<!--[\s\S]*?-->/gu, '');
      inComment = false;
    }
    const comment = line.indexOf('<!--');
    if (comment >= 0) {
      inComment = true;
      line = line.slice(0, comment);
    }

    if (!line.trim() || /^ {0,3}#{1,6}(?:[ \t]|$)/u.test(line) || RULE.test(line)
      || /^(?: {4}| {0,3}\t)/u.test(line) || REFERENCE.test(line)) {
      if (paragraph.length) break;
      continue;
    }
    const next = lines[index + 1] ?? '';
    if (!paragraph.length && /^ {0,3}(?:=+|-+)[ \t]*$/u.test(next)) {
      index++;
      continue;
    }
    if (line.includes('|') && next.trim().replace(/^\||\|$/gu, '').split('|').every(cell => /^\s*:?-+:?\s*$/u.test(cell))) {
      if (paragraph.length) break;
      index++;
      while (lines[index + 1]?.includes('|')) index++;
      continue;
    }
    if (/^ {0,3}(?:[-+*]|\d{1,9}[.)])[ \t]+/u.test(line)) {
      if (paragraph.length) break;
      while (lines[index + 1]?.trim()) index++;
      continue;
    }
    const html = /^ {0,3}<(\/?)([a-z][\w-]*)(?=[\s/>]|$)/iu.exec(line);
    if (html || /^ {0,3}<(?:!|\?)/u.test(line)) {
      if (paragraph.length) break;
      while (!line.includes('>') && index + 1 < lines.length) line = lines[++index];
      if (html && !html[1] && !/^(?:area|base|br|col|embed|hr|img|input|link|meta|param|source|track|wbr)$/iu.test(html[2])) {
        const end = new RegExp(`</${html[2]}\\s*>`, 'iu');
        if (!end.test(line) && !/\/>\s*$/u.test(line)) {
          const close = lines.findIndex((candidate, position) => position > index && end.test(candidate));
          if (close >= 0) index = close;
          else while (lines[index + 1]?.trim()) index++;
        }
      }
      continue;
    }
    const prose = plainLine(line, references);
    if (prose) paragraph.push(prose);
    else if (paragraph.length) break;
  }
  return paragraph.join(' ').replace(/\s+/gu, ' ');
}
