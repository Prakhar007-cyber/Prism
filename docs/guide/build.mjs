/**
 * docs/guide/build.mjs - builds docs/Prism-Guide-Hinglish.pdf from the chapter files in this folder.
 *
 * Why a custom builder: code excerpts are pulled from the REAL source files at build time
 * (`@code path start-end`), so the guide can never show code that differs from the project.
 * Steps: markdown-ish chapters -> one HTML file -> headless Chrome prints PDF -> pypdf finds the
 * page of every heading -> second render with page numbers filled into the table of contents.
 *
 * Usage: node docs/guide/build.mjs   (needs Chrome and Python with pypdf)
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const outPdf = path.join(root, 'docs', 'Prism-Guide-Hinglish.pdf');
const work = path.join(root, '.data', 'guide-build');
const CHROME = process.env.CHROME ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe';
fs.mkdirSync(work, { recursive: true });

const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// ---------- syntax highlighting (tiny, per language) ----------
const KW = {
  js: 'import export from const let var function async await return if else for while of in new class extends interface type implements throw try catch finally switch case default break continue typeof instanceof as void null undefined true false this readonly public private static enum keyof',
  py: 'def return if elif else for while in not and or import from as class try except finally raise with None True False is lambda pass yield',
  sql: 'SELECT FROM WHERE INSERT INTO VALUES UPDATE SET DELETE CREATE TABLE INDEX ON PRIMARY KEY REFERENCES NOT NULL DEFAULT UNIQUE AND OR AS JOIN LEFT GROUP BY ORDER LIMIT RETURNING CONFLICT DO NOTHING BEGIN END IF THEN RAISE EXCEPTION TRIGGER FUNCTION RETURNS LANGUAGE BEFORE FOR EACH ROW EXECUTE PROCEDURE CHECK ALTER ADD COLUMN WITH COALESCE CASE WHEN ELSE DISTINCT COUNT SUM EXISTS IN IS BIGINT INT TEXT JSONB TIMESTAMPTZ SERIAL BIGSERIAL BOOLEAN DOUBLE PRECISION UNNEST FILTER OVER',
};
function langOf(file) {
  const ext = path.extname(file).slice(1);
  if (ext === 'py') return 'py';
  if (ext === 'sql') return 'sql';
  if (['yml', 'yaml', 'json', 'md', 'txt', 'sh'].includes(ext)) return 'plain';
  return 'js';
}
function tokens(code, lang) {
  if (lang === 'plain') return [{ cls: '', text: code }];
  const comment = lang === 'py' ? String.raw`#[^\n]*` : lang === 'sql' ? String.raw`--[^\n]*` : String.raw`\/\*[\s\S]*?\*\/|\/\/[^\n]*`;
  const str =
    lang === 'js'
      ? String.raw`'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"|\x60(?:\\.|[^\x60\\])*\x60`
      : String.raw`'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"`;
  const kws = KW[lang].split(' ').join('|');
  const re = new RegExp(`(${comment})|(${str})|\\b(\\d[\\d_]*(?:\\.\\d+)?(?:e[+-]?\\d+)?)\\b|\\b(${kws})\\b`, lang === 'sql' ? 'gi' : 'g');
  const out = [];
  let last = 0;
  for (const m of code.matchAll(re)) {
    if (m.index > last) out.push({ cls: '', text: code.slice(last, m.index) });
    const cls = m[1] ? 'c' : m[2] ? 's' : m[3] ? 'n' : 'k';
    out.push({ cls, text: m[0] });
    last = m.index + m[0].length;
  }
  if (last < code.length) out.push({ cls: '', text: code.slice(last) });
  return out;
}
/** Highlighted code split into lines, re-opening spans that cross a newline. */
function codeLines(code, lang) {
  const lines = [''];
  for (const t of tokens(code, lang)) {
    t.text.split('\n').forEach((piece, i) => {
      if (i > 0) lines.push('');
      if (piece) lines[lines.length - 1] += t.cls ? `<span class="${t.cls}">${esc(piece)}</span>` : esc(piece);
    });
  }
  return lines;
}
function codeBlock(code, lang, { file, from = 1, title } = {}) {
  const lines = codeLines(code.replace(/\s+$/, ''), lang);
  const body = lines.map((l, i) => `<div class="ln" data-n="${from + i}">${l || ' '}</div>`).join('');
  const head = file
    ? `<div class="code-head"><span>${esc(file)}</span><span>${title ? esc(title) + ' · ' : ''}lines ${from}–${from + lines.length - 1}</span></div>`
    : title
      ? `<div class="code-head"><span>${esc(title)}</span></div>`
      : '';
  return `<div class="code">${head}<pre>${body}</pre></div>`;
}
function includeCode(spec) {
  // @code path [a-b] [| title]
  const [left, title] = spec.split('|').map((s) => s.trim());
  const [file, range] = left.split(/\s+/);
  const abs = path.join(root, file);
  if (!fs.existsSync(abs)) throw new Error(`@code: missing file ${file}`);
  const all = fs.readFileSync(abs, 'utf8').replace(/\r/g, '').split('\n');
  let a = 1;
  let b = all.length;
  if (range) [a, b] = range.split('-').map(Number);
  if (!(a >= 1 && b <= all.length && a <= b)) throw new Error(`@code: bad range ${spec} (file has ${all.length} lines)`);
  return codeBlock(all.slice(a - 1, b).join('\n'), langOf(file), { file, from: a, title });
}

// ---------- markdown-ish to HTML ----------
function inline(s) {
  const codes = [];
  s = s.replace(/`([^`]+)`/g, (_, c) => `\u0000${codes.push(c) - 1}\u0000`);
  s = esc(s)
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[\s(])_([^_]+)_(?=[\s).,:;!?]|$)/g, '$1<em>$2</em>')
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '<a href="$2">$1</a>');
  return s.replace(/\u0000(\d+)\u0000/g, (_, i) => `<code>${esc(codes[Number(i)])}</code>`);
}
const headings = [];
function slug(n) {
  return `h${n}`;
}
function convert(md) {
  const lines = md.replace(/\r/g, '').split('\n');
  const html = [];
  let i = 0;
  const para = [];
  const flush = () => {
    if (para.length) html.push(`<p>${inline(para.join(' '))}</p>`);
    para.length = 0;
  };
  while (i < lines.length) {
    const line = lines[i];
    const t = line.trim();
    if (!t) {
      flush();
      i++;
      continue;
    }
    let m;
    if ((m = /^(#{1,3}) (.*)$/.exec(t))) {
      flush();
      const level = m[1].length;
      const id = slug(headings.length);
      headings.push({ level, text: m[2], id });
      const marker = `<span class="mk">@@${id}@@</span>`;
      html.push(`<h${level} id="${id}">${marker}${inline(m[2])}</h${level}>`);
      i++;
    } else if (t.startsWith('@code ')) {
      flush();
      html.push(includeCode(t.slice(6)));
      i++;
    } else if (t === '@pagebreak') {
      flush();
      html.push('<div class="pb"></div>');
      i++;
    } else if (t.startsWith('```')) {
      flush();
      const lang = t.slice(3).trim() || 'plain';
      const buf = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith('```')) buf.push(lines[i++]);
      i++;
      const title = lang === 'plain' ? '' : '';
      html.push(codeBlock(buf.join('\n'), ['js', 'ts', 'py', 'sql'].includes(lang) ? (lang === 'ts' ? 'js' : lang) : 'plain', { title }));
    } else if (t.startsWith('|')) {
      flush();
      const rows = [];
      while (i < lines.length && lines[i].trim().startsWith('|')) rows.push(lines[i++].trim());
      const cells = (r) => r.replace(/^\||\|$/g, '').split(/(?<!\\)\|/).map((c) => inline(c.trim().replace(/\\\|/g, '|')));
      const head = cells(rows[0]);
      const body = rows.slice(2).map(cells);
      html.push(
        `<table><thead><tr>${head.map((c) => `<th>${c}</th>`).join('')}</tr></thead><tbody>${body
          .map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join('')}</tr>`)
          .join('')}</tbody></table>`,
      );
    } else if (/^(>|!>|\?>) /.test(t)) {
      flush();
      const kind = t.startsWith('!>') ? 'tip' : t.startsWith('?>') ? 'qa' : 'note';
      const buf = [];
      const prefix = t.slice(0, t.indexOf(' ') + 1);
      while (i < lines.length && lines[i].trim().startsWith(prefix)) buf.push(lines[i++].trim().slice(prefix.length));
      const paras = buf.join('\n').split(/\n(?=\S)/).join(' ');
      html.push(`<div class="box ${kind}">${paras.split(/ ?\u00b6 ?/).map((p) => `<p>${inline(p)}</p>`).join('')}</div>`);
    } else if (/^(- |\d+\. )/.test(t)) {
      flush();
      const ordered = /^\d+\. /.test(t);
      const items = [];
      while (i < lines.length && lines[i].trim()) {
        const s = lines[i].trim();
        if (/^(- |\d+\. )/.test(s)) items.push(s.replace(/^(- |\d+\. )/, ''));
        else if (/^(@|>|!>|\?>|\||#|```|<)/.test(s)) break;
        else items[items.length - 1] += ' ' + s;
        i++;
      }
      const tag = ordered ? 'ol' : 'ul';
      html.push(`<${tag}>${items.map((x) => `<li>${inline(x)}</li>`).join('')}</${tag}>`);
    } else if (t.startsWith('<')) {
      flush();
      const buf = [];
      while (i < lines.length && lines[i].trim()) buf.push(lines[i++]);
      html.push(buf.join('\n'));
    } else {
      para.push(t);
      i++;
    }
  }
  flush();
  return html.join('\n');
}

// ---------- assemble ----------
const chapters = fs
  .readdirSync(here)
  .filter((f) => /^\d\d-.*\.md$/.test(f))
  .sort();
const bodyHtml = chapters.map((f) => `<section>${convert(fs.readFileSync(path.join(here, f), 'utf8'))}</section>`).join('\n');
const css = fs.readFileSync(path.join(here, 'guide.css'), 'utf8');
const cover = fs.readFileSync(path.join(here, 'cover.html'), 'utf8');

function render(pages) {
  const toc = headings
    .filter((h) => h.level <= 2)
    .map(
      (h) =>
        `<div class="toc-${h.level}"><a href="#${h.id}">${inline(h.text)}</a><span class="dots"></span><span class="pg">${pages?.[h.id] ?? '000'}</span></div>`,
    )
    .join('');
  return `<!doctype html><html lang="hi-Latn"><head><meta charset="utf-8"><title>Prism - Poora Guide (Hinglish)</title><style>${css}</style></head><body>${cover}<div class="toc"><h1 class="toc-title">Vishay soochi (Table of Contents)</h1>${toc}</div>${bodyHtml}</body></html>`;
}
function print(html, pdf) {
  const file = path.join(work, 'guide.html');
  fs.writeFileSync(file, html);
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'prism-guide-'));
  execFileSync(CHROME, [
    '--headless=new',
    '--disable-gpu',
    '--no-pdf-header-footer',
    `--user-data-dir=${profile}`,
    `--print-to-pdf=${pdf}`,
    'file:///' + file.replace(/\\/g, '/'),
  ], { stdio: 'ignore' });
  fs.rmSync(profile, { recursive: true, force: true });
}

const pass1 = path.join(work, 'pass1.pdf');
print(render(null), pass1);
const map = JSON.parse(execFileSync('python', [path.join(here, 'pagemap.py'), pass1], { encoding: 'utf8' }));
const missing = headings.filter((h) => h.level <= 2 && !map[h.id]);
if (missing.length) console.warn('headings without a page:', missing.map((h) => h.text));
print(render(map), outPdf);
const total = JSON.parse(execFileSync('python', [path.join(here, 'pagemap.py'), outPdf, '--count'], { encoding: 'utf8' }));
console.log(`wrote ${path.relative(root, outPdf)}: ${total.pages} pages, ${headings.length} headings, ${chapters.length} chapter files`);
