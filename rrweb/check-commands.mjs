// Upstream changes the arguments of its Tauri commands now and then. A call from our layer that misses one fails only
// when a user gets there (deleting in Files, 1.20 → 1.21), so compare every call in our files with the Rust signatures.
// Usage: node rrweb/check-commands.mjs   (exit 1 with the list of calls that cannot work)
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const walk = (dir, ext) => fs.readdirSync(path.join(root, dir), { withFileTypes: true }).flatMap((e) => {
  const p = path.join(dir, e.name);
  if (e.isDirectory()) return ['node_modules', 'target', 'dist-web', 'dist-bridge'].includes(e.name) ? [] : walk(p, ext);
  return ext.test(e.name) && !/\.test\./.test(e.name) ? [p] : [];
});
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

/** Text between the bracket at `open` and its partner */
function inside(s, open) {
  const pairs = { '(': ')', '{': '}', '[': ']' };
  let depth = 0;
  for (let i = open; i < s.length; i++) {
    if (`'"\``.includes(s[i])) { const q = s[i]; for (i++; i < s.length && s[i] !== q; i++) if (s[i] === '\\') i++; continue; }
    if (pairs[s[i]]) depth++;
    else if (Object.values(pairs).includes(s[i]) && --depth === 0) return s.slice(open + 1, i);
  }
  return '';
}
function splitTop(s) {
  const out = [''];
  let depth = 0;
  for (const c of s) {
    if ('(<[{'.includes(c)) depth++;
    if (')>]}'.includes(c)) depth--;
    if (c === ',' && depth === 0) out.push(''); else out[out.length - 1] += c;
  }
  return out.map((x) => x.trim()).filter(Boolean);
}

const commands = new Map();
for (const file of walk('src-tauri/src', /\.rs$/)) {
  const s = read(file);
  for (const m of s.matchAll(/#\[tauri::command[^\]]*\]\s*(?:#\[[^\]]*\]\s*)*pub(?:\([a-z]+\))? (?:async )?fn (\w+)(?:<[^>(]*>)?\(/g)) {
    const args = splitTop(inside(s, m.index + m[0].length - 1).replace(/\/\/.*$/gm, '')).map((a) => /^(?:mut )?(\w+)\s*:\s*([\s\S]+)$/.exec(a)).filter(Boolean)
      .filter(([, , type]) => !/^(?:Option|tauri::ipc::Request|Request|Channel)|AppHandle|State<|Window/.test(type.trim()));
    commands.set(m[1], args.map(([, name]) => name.replace(/_(\w)/g, (_, c) => c.toUpperCase())));
  }
}

const names = new Map([...read('src/types/invokes.ts').matchAll(/(\w+) = '(\w+)'/g)].map((m) => [m[1], m[2]]));
const problems = [];
let calls = 0;
for (const file of [...walk('rrweb', /\.(mjs|ts)$/), ...walk('src/agent', /\.tsx?$/)]) {
  if (file.endsWith('check-commands.mjs')) continue;
  const s = read(file);
  for (const m of s.matchAll(/\b(?:bridge|limitedBridge|invoke)(?:<[^()]*>)?\(\s*(?:'([a-z]\w+)'|Invokes\.(\w+))\s*(,?)\s*/g)) {
    const name = m[1] ?? names.get(m[2]);
    const at = `${file}:${s.slice(0, m.index).split('\n').length}`;
    calls++;
    if (!commands.has(name)) { problems.push(`${at} ${name ?? m[2]}: no such command`); continue; }
    const rest = s.slice(m.index + m[0].length);
    if (m[3] && rest[0] !== '{') continue; // arguments built elsewhere
    const body = m[3] ? inside(rest, 0) : '';
    if (body.includes('...')) continue;
    const missing = commands.get(name).filter((a) => !new RegExp(`\\b${a}\\b`).test(body));
    if (missing.length) problems.push(`${at} ${name}: missing ${missing.join(', ')}`);
  }
}
if (commands.size < 100 || calls < 20) problems.push(`only ${commands.size} commands and ${calls} calls found: this check no longer understands the code`);
if (problems.length) { console.error(problems.join('\n')); process.exit(1); }
console.log(`${calls} calls match the ${commands.size} RapidRAW commands`);
