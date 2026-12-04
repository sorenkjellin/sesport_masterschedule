#!/usr/bin/env node
// Turns a Markdown file into an HTML page that pastes well into Google Docs: open the page in a
// browser, select all (Cmd+A), copy and paste into a Google Doc. Headings become Docs headings,
// tables keep their borders, and code keeps a monospace font on a grey background (a one-cell
// table, since Docs drops the background of pasted paragraphs).
//
// Covers the Markdown the docs here use: # headings, paragraphs, **bold**, *italic*, `code`,
// [links](url), - and 1. lists (one level), | tables |, ``` code blocks ```.
//
//   node scripts/md-to-gdocs.js docs/ingest-api/supplier-guide.md   writes supplier-guide.html beside it
// A language before the extension (supplier-guide.sv.md) sets the page's language (lang="sv").
'use strict';
const fs = require('node:fs');
const path = require('node:path');

const FONT = 'Arial, sans-serif';
const MONO = "'Courier New', monospace";
const CODE_BG = '#f3f3f3';
const CODE_FG = '#188038';
const BORDER = '1px solid #bfbfbf';

const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** Inline Markdown: code first (its content is left alone), then links, bold and italic. */
function inline(text) {
  const codes = [];
  let s = text.replace(/\\\|/g, '|').replace(/`([^`]+)`/g, (m, c) => {
    codes.push(`<span style="font-family:${MONO};color:${CODE_FG}">${esc(c)}</span>`);
    return `\u0000${codes.length - 1}\u0000`;
  });
  s = esc(s)
    .replace(/\\\*/g, '&#42;')
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '<a href="$2">$1</a>')
    .replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>')
    .replace(/(^|[^*])\*([^*\s][^*]*)\*/g, '$1<i>$2</i>');
  return s.replace(/\u0000(\d+)\u0000/g, (m, i) => codes[i]);
}

function cells(line) {
  return line.trim().replace(/^\|/, '').replace(/\|$/, '').split(/(?<!\\)\|/).map((c) => c.trim());
}

function convert(md) {
  const lines = md.replace(/\r\n/g, '\n').split('\n');
  const out = [];
  let i = 0;
  const para = [];
  const flush = () => {
    if (para.length) out.push(`<p>${inline(para.join(' '))}</p>`);
    para.length = 0;
  };
  while (i < lines.length) {
    const line = lines[i];
    let m;
    if (/^```/.test(line)) {
      flush();
      const code = [];
      for (i++; i < lines.length && !/^```/.test(lines[i]); i++) code.push(lines[i]);
      i++;
      out.push(`<table style="border-collapse:collapse;width:100%;margin:6px 0"><tr><td style="background:${CODE_BG};` +
        `border:${BORDER};padding:8px"><pre style="margin:0;font-family:${MONO};font-size:9pt;white-space:pre-wrap">` +
        `${esc(code.join('\n'))}</pre></td></tr></table>`);
      continue;
    }
    if ((m = /^(#{1,4})\s+(.*)$/.exec(line))) {
      flush();
      out.push(`<h${m[1].length}>${inline(m[2])}</h${m[1].length}>`);
      i++;
      continue;
    }
    if (/^\s*\|/.test(line) && i + 1 < lines.length && /^\s*\|[\s:|-]+\|\s*$/.test(lines[i + 1])) {
      flush();
      const head = cells(line);
      const rows = [];
      for (i += 2; i < lines.length && /^\s*\|/.test(lines[i]); i++) rows.push(cells(lines[i]));
      const td = (c, tag) => `<${tag} style="border:${BORDER};padding:4px 8px;text-align:left;vertical-align:top">${inline(c)}</${tag}>`;
      const headRow = head.some(Boolean) ? `<tr>${head.map((c) => td(c, 'th')).join('')}</tr>` : '';
      out.push(`<table style="border-collapse:collapse;margin:6px 0">${headRow}` +
        rows.map((r) => `<tr>${r.map((c) => td(c, 'td')).join('')}</tr>`).join('') + '</table>');
      continue;
    }
    if ((m = /^(\s*)([-*]|\d+\.)\s+(.*)$/.exec(line))) {
      flush();
      const ordered = /\d/.test(m[2]);
      const items = [];
      while (i < lines.length) {
        const item = /^(\s*)([-*]|\d+\.)\s+(.*)$/.exec(lines[i]);
        if (item) { items.push(item[3]); i++; continue; }
        if (/^\s{2,}\S/.test(lines[i]) && items.length) { items[items.length - 1] += ' ' + lines[i].trim(); i++; continue; }
        break;
      }
      const tag = ordered ? 'ol' : 'ul';
      out.push(`<${tag}>${items.map((t) => `<li>${inline(t)}</li>`).join('')}</${tag}>`);
      continue;
    }
    if (!line.trim()) { flush(); i++; continue; }
    para.push(line.trim());
    i++;
  }
  flush();
  return out.join('\n');
}

function page(md, lang) {
  const title = (/^#\s+(.*)$/m.exec(md) || [, 'Document'])[1];
  return `<!doctype html>
<html lang="${lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<style>
  body { font-family: ${FONT}; font-size: 11pt; line-height: 1.4; color: #000; background: #fff; max-width: 820px; margin: 24px auto; padding: 0 16px; }
  h1 { font-size: 20pt; font-weight: normal; } h2 { font-size: 16pt; font-weight: normal; } h3 { font-size: 13pt; font-weight: normal; color: #434343; }
  a { color: #1155cc; }
</style></head>
<body>
${convert(md)}
</body></html>
`;
}

if (require.main === module) {
  const src = process.argv[2];
  if (!src) { console.error('Usage: node scripts/md-to-gdocs.js FILE.md'); process.exit(1); }
  const dest = src.replace(/\.md$/, '') + '.html';
  const lang = (/\.([a-z]{2})\.md$/.exec(src) || [, 'en'])[1];
  fs.writeFileSync(dest, page(fs.readFileSync(src, 'utf8'), lang));
  console.log('Wrote ' + dest + '. Open it in a browser, select all, copy, and paste into a Google Doc.');
}

module.exports = { convert, inline };
