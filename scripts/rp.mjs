#!/usr/bin/env node
// rp.mjs — helper for the reviewable-prs skill. Zero dependencies (Node >= 18, git >= 2.38, gh optional).
// The agent does the thinking (what is a concern, what is the sentence); this script does the bookkeeping
// (workspace graph, ownership, size, lossless check, conflicts, per-slice state, PR bodies).
//
// Usage: node rp.mjs <command> [options]      (run `node rp.mjs help`)
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// ---------- small helpers ----------
const run = (cmd, args, o = {}) =>
  execFileSync(cmd, args, { encoding: 'utf8', maxBuffer: 1 << 28, stdio: ['pipe', 'pipe', 'pipe'], ...o }).trim();
const git = (args, cwd) => run('git', args, cwd ? { cwd } : {});
const tryGit = (args, cwd) => { try { return git(args, cwd); } catch { return null; } };
const die = (msg, code = 2) => { console.error(`rp: ${msg}`); process.exit(code); };

function parseArgs(argv) {
  const pos = [], flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const k = a.slice(2);
      const next = argv[i + 1];
      const v = next !== undefined && !next.startsWith('--') ? (i++, next) : true;
      flags[k] = k in flags ? [].concat(flags[k], v) : v;
    } else pos.push(a);
  }
  return { pos, flags };
}
const asList = (v) => (v === undefined ? [] : [].concat(v));

const TOP = () => git(['rev-parse', '--show-toplevel']);
const COMMON = () => git(['rev-parse', '--path-format=absolute', '--git-common-dir']);
const DATA = () => path.join(COMMON(), 'reviewable-prs'); // shared by every worktree, never committed
const PLAN = () => path.join(DATA(), 'plan.json');
const STATE_DIR = () => path.join(DATA(), 'state');          // one file per slice: no write races between parallel workers
const readJson = (f, d) => (fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : d);
const writeJson = (f, o) => {
  fs.mkdirSync(path.dirname(f), { recursive: true });
  const tmp = `${f}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(o, null, 2) + '\n');
  fs.renameSync(tmp, f);
};

const loadPlan = () => { const p = readJson(PLAN()); if (!p) die(`no plan at ${PLAN()} (run \`rp init-plan\` or write it)`); return p; };
const stateFile = (id) => path.join(STATE_DIR(), `${id}.json`);
const getState = (id) => readJson(stateFile(id), { id, status: 'planned' });
const setState = (id, patch) => { const s = { ...getState(id), ...patch, id, updatedAt: new Date().toISOString() }; writeJson(stateFile(id), s); return s; };

// A claim is a separate file from the slice state so two workers cannot both pass a read-then-write.
// The owner is the agent name (--owner or RP_OWNER), not the pid of this short-lived process.
// Liveness is the timestamp: the worker renews it with `rp heartbeat`. A coordinator that saw the
// worker exit releases the claim with `rp recover --owner <name>` without waiting out the ttl.
function ownerOf(flags = {}) {
  if (flags.owner && flags.owner !== true) return String(flags.owner);
  if (process.env.RP_OWNER) return process.env.RP_OWNER;
  const f = path.join(DATA(), 'session-owner');
  try {
    const cur = fs.readFileSync(f, 'utf8').trim();
    if (cur) return cur;
  } catch { /* the first command in this clone creates it */ }
  const id = `${os.hostname()}-${process.ppid || process.pid}`;
  fs.mkdirSync(path.dirname(f), { recursive: true });
  try {
    const fd = fs.openSync(f, 'wx');
    fs.writeSync(fd, id);
    fs.closeSync(fd);
    return id;
  } catch {
    return fs.readFileSync(f, 'utf8').trim() || id;
  }
}
function ttlOf(flags = {}) {
  if (flags.ttl !== undefined && flags.ttl !== true) return Number(flags.ttl);
  if (process.env.RP_TTL) return Number(process.env.RP_TTL);
  return 15 * 60;
}
const claimFile = (id) => path.join(DATA(), 'claims', `${id}.json`);
function claimLive(claim, ttl) {
  if (!claim?.at || !(ttl > 0)) return false;
  const age = (Date.now() - Date.parse(claim.at)) / 1000;
  return Number.isFinite(age) && age >= 0 && age < ttl;
}
function takeClaim(id, owner, ttl) {
  const file = claimFile(id);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const payload = () => JSON.stringify({ id, owner, host: os.hostname(), at: new Date().toISOString() }) + '\n';
  for (let i = 0; i < 3; i++) {
    try {
      const fd = fs.openSync(file, 'wx');
      fs.writeSync(fd, payload());
      fs.closeSync(fd);
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      const cur = readJson(file, null);
      if (cur?.owner === owner) {
        const tmp = `${file}.${process.pid}.tmp`;
        fs.writeFileSync(tmp, payload());
        fs.renameSync(tmp, file);
        return JSON.parse(fs.readFileSync(file, 'utf8'));
      }
      if (claimLive(cur, ttl)) {
        const age = Math.round((Date.now() - Date.parse(cur.at)) / 1000);
        die(`slice ${id} is claimed by ${cur.owner} since ${cur.at} (${age}s old, ttl ${ttl}s). The owner renews with \`rp heartbeat ${id} --owner ${cur.owner}\`. A dead worker is released with \`rp recover --owner ${cur.owner}\`.`);
      }
      try { fs.rmSync(file, { force: true }); } catch { /* the other worker removed it first */ }
    }
  }
  die(`could not claim ${id}`);
}
function releaseClaim(id, owner) {
  const file = claimFile(id);
  if (!fs.existsSync(file)) return;
  const cur = readJson(file, null);
  if (owner && cur?.owner && cur.owner !== owner) return;
  fs.rmSync(file, { force: true });
}

function baseRef(plan, flags = {}) {
  const b = flags.base || plan?.base || tryGit(['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'])?.replace(/^origin\//, '')
    || ['main', 'master', 'trunk', 'develop'].find((n) => tryGit(['rev-parse', '--verify', '-q', `origin/${n}`]) || tryGit(['rev-parse', '--verify', '-q', n]));
  if (!b) die('cannot resolve base; pass --base or set "base" in the plan');
  return tryGit(['rev-parse', '--verify', '-q', `origin/${b}`]) ? `origin/${b}` : b;
}

// ---------- glob / classification ----------
const globToRe = (g) => {
  if (!/[*?]/.test(g)) { const d = g.replace(/\/$/, ''); return new RegExp(`^${d.replace(/[.+^${}()|[\]\\]/g, '\\$&')}(/.*)?$`); }
  let r = '';
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === '*') { if (g[i + 1] === '*') { r += '.*'; i++; if (g[i + 1] === '/') i++; } else r += '[^/]*'; }
    else if (c === '?') r += '[^/]';
    else r += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${r}$`);
};
const matchesAny = (file, globs) => globs.some((g) => globToRe(g).test(file));

const LOCKFILE = /(^|\/)(pnpm-lock\.yaml|package-lock\.json|yarn\.lock|bun\.lockb?|Cargo\.lock|poetry\.lock|uv\.lock|go\.sum|Gemfile\.lock|composer\.lock)$/;
const GENERATED = [LOCKFILE, /\.snap$/, /(^|\/)__snapshots__\//, /\.generated\.[a-z]+$/, /\.min\.(js|css)$/, /(^|\/)dist\//];
const TESTISH = [/(^|\/)(tests?|__tests__|spec|e2e)\//, /\.(test|spec)\.[cm]?[jt]sx?$/, /_test\.(go|py|rs)$/, /(^|\/)test_[^/]+\.py$/];
const DOCISH = [/\.(md|mdx|rst|txt)$/, /(^|\/)docs?\//];

function attrGenerated(files, cwd) {
  if (!files.length) return new Set();
  try {
    const out = execFileSync('git', ['check-attr', 'linguist-generated', '--stdin'], { cwd, input: files.join('\n'), encoding: 'utf8' });
    return new Set(out.split('\n').map((l) => l.match(/^(.*): linguist-generated: (set|true)$/)?.[1]).filter(Boolean));
  } catch { return new Set(); }
}
function kindOf(file, attrSet) {
  if (attrSet?.has(file) || GENERATED.some((r) => r.test(file))) return 'generated';
  if (TESTISH.some((r) => r.test(file))) return 'tests';
  if (DOCISH.some((r) => r.test(file))) return 'docs';
  return 'logic';
}

// git prints a rename as "old => new" or "dir/{old => new}/file". The line counts are the
// real delta (0 for a pure rename). Ownership follows the new path.
function diffPath(file) {
  const brace = file.match(/^(.*)\{(.*?) => (.*?)\}(.*)$/);
  if (brace) return `${brace[1]}${brace[3]}${brace[4]}`;
  const marker = ' => ';
  const at = file.lastIndexOf(marker);
  if (at !== -1) return file.slice(at + marker.length);
  return file;
}
function numstat(range, cwd) {
  const out = git(['diff', '--numstat', range], cwd);
  const files = out ? out.split('\n').map((l) => {
    const [a, d, ...rest] = l.split('\t');
    return { file: diffPath(rest.join('\t')), added: a === '-' ? 0 : +a, deleted: d === '-' ? 0 : +d };
  }) : [];
  const attr = attrGenerated(files.map((f) => f.file), cwd || undefined);
  const s = { logic: 0, tests: 0, docs: 0, generated: 0, files: files.length, generatedFiles: [], byFile: [] };
  for (const f of files) {
    const k = kindOf(f.file, attr), n = f.added + f.deleted;
    s[k] += n; if (k === 'generated') s.generatedFiles.push(f.file);
    s.byFile.push({ ...f, kind: k, lines: n });
  }
  return s;
}

// ---------- workspace graph ----------
function expandMember(root, pat) {
  pat = pat.replace(/\/$/, '');
  if (pat.startsWith('!')) return [];
  if (!/[*?]/.test(pat)) return [pat];
  const star = pat.indexOf('*');
  const parent = pat.slice(0, star).replace(/\/[^/]*$/, '') || '.';
  const re = globToRe(pat.replace(/\*\*/g, '*'));
  const dir = path.join(root, parent);
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory() && d.name !== 'node_modules')
    .map((d) => (parent === '.' ? d.name : `${parent}/${d.name}`)).filter((p) => re.test(p));
}

function goModule(dir, root) {
  const mt = fs.readFileSync(path.join(root, dir, 'go.mod'), 'utf8');
  const name = mt.match(/^module\s+(\S+)/m)?.[1] || dir;
  const replaces = [...mt.matchAll(/^replace\s+.*?=>\s+(\.\.?\/\S+)/gm)].map((m) => path.normalize(path.join(dir, m[1])));
  const requires = [...mt.matchAll(/^require\s+(\S+)\s+v\S+/gm)].map((m) => m[1]);
  const block = mt.match(/^require\s*\(([^)]*)\)/m);
  if (block) for (const l of block[1].split('\n')) {
    const m = l.match(/^\s*(\S+)\s+v\S+/);
    if (m) requires.push(m[1]);
  }
  return { name, dir, replaces, requires };
}
function detectGo(root) {
  let dirs = [];
  const take = (raw) => {
    const d = raw.replace(/^\.\//, '').replace(/\/$/, '');
    if (d && fs.existsSync(path.join(root, d, 'go.mod')) && !dirs.includes(d)) dirs.push(d);
  };
  const work = path.join(root, 'go.work');
  if (fs.existsSync(work)) {
    const txt = fs.readFileSync(work, 'utf8');
    const block = txt.match(/use\s*\(([^)]*)\)/);
    if (block) for (const l of block[1].split('\n')) { const m = l.match(/(\.\/\S+)/); if (m) take(m[1]); }
    for (const m of txt.matchAll(/^use\s+(\.\/\S+)/gm)) take(m[1]);
  } else {
    const consider = (rel) => { if (fs.existsSync(path.join(root, rel, 'go.mod'))) dirs.push(rel); };
    let top = [];
    try { top = fs.readdirSync(root, { withFileTypes: true }); } catch { return []; }
    for (const e of top) {
      if (!e.isDirectory() || e.name === '.git' || e.name === 'vendor' || e.name === 'node_modules') continue;
      consider(e.name);
      let kids = [];
      try { kids = fs.readdirSync(path.join(root, e.name), { withFileTypes: true }); } catch { continue; }
      for (const k of kids) if (k.isDirectory() && k.name !== 'vendor' && k.name !== 'node_modules') consider(`${e.name}/${k.name}`);
    }
    if (dirs.length < 2) return [];
  }
  const mods = dirs.map((d) => goModule(d, root));
  const byDir = new Map(mods.map((m) => [path.normalize(m.dir), m.name]));
  const byName = new Set(mods.map((m) => m.name));
  return mods.map((m) => ({
    name: m.name, dir: m.dir, kind: 'go',
    deps: [...new Set([...m.replaces.map((p) => byDir.get(p)).filter(Boolean), ...m.requires.filter((r) => byName.has(r))])],
  }));
}
function tomlSection(txt, name) {
  const esc = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = txt.match(new RegExp(`(?:^|\\n)\\[${esc}\\][^\\n]*\\n([\\s\\S]*?)(?=\\n\\[|$)`));
  return m ? m[1] : '';
}
function projectName(txt, fallback) {
  const body = tomlSection(txt, 'project') || tomlSection(txt, 'tool.poetry');
  return body.match(/^\s*name\s*=\s*["']([^"']+)["']/m)?.[1] || fallback;
}
function detectPython(root) {
  const rootDoc = path.join(root, 'pyproject.toml');
  if (!fs.existsSync(rootDoc)) return [];
  const txt = fs.readFileSync(rootDoc, 'utf8');
  const mem = tomlSection(txt, 'tool.uv.workspace').match(/members\s*=\s*\[([^\]]*)\]/);
  if (!mem) return [];
  const found = [];
  for (const g of [...mem[1].matchAll(/["']([^"']+)["']/g)].map((m) => m[1])) for (const d of expandMember(root, g)) {
    const doc = path.join(root, d, 'pyproject.toml');
    if (!fs.existsSync(doc)) continue;
    const body = fs.readFileSync(doc, 'utf8');
    const sources = tomlSection(body, 'tool.uv.sources');
    const deps = [...sources.matchAll(/^\s*([\w.-]+)\s*=\s*\{[^}\n]*workspace\s*=\s*true/gm)].map((m) => m[1]);
    found.push({ name: projectName(body, d), dir: d, kind: 'python', deps });
  }
  return found;
}

export function detectPackages(root) {
  const pkgs = [];
  const pj = readJson(path.join(root, 'package.json'));
  let globs = [];
  const pnpm = path.join(root, 'pnpm-workspace.yaml');
  if (fs.existsSync(pnpm)) {
    let inPk = false;
    for (const l of fs.readFileSync(pnpm, 'utf8').split('\n')) {
      if (/^packages\s*:/.test(l)) { inPk = true; continue; }
      if (inPk) { const m = l.match(/^\s*-\s*['"]?([^'"#\s]+)['"]?/); if (m) globs.push(m[1]); else if (/^\S/.test(l)) inPk = false; }
    }
  }
  if (pj?.workspaces) globs.push(...(Array.isArray(pj.workspaces) ? pj.workspaces : pj.workspaces.packages || []));
  for (const g of globs) for (const d of expandMember(root, g)) {
    const m = readJson(path.join(root, d, 'package.json'));
    if (m) pkgs.push({ name: m.name || d, dir: d, kind: 'node', deps: Object.keys({ ...m.dependencies, ...m.devDependencies, ...m.peerDependencies, ...m.optionalDependencies }) });
  }
  const cargo = path.join(root, 'Cargo.toml');
  if (fs.existsSync(cargo)) { // workspace members; path deps may span lines
    const txt = fs.readFileSync(cargo, 'utf8');
    const mem = txt.match(/members\s*=\s*\[([^\]]*)\]/s);
    const crates = [];
    if (mem) for (const g of [...mem[1].matchAll(/"([^"]+)"/g)].map((m) => m[1])) for (const d of expandMember(root, g)) {
      const t = path.join(root, d, 'Cargo.toml'); if (!fs.existsSync(t)) continue;
      const ct = fs.readFileSync(t, 'utf8');
      const name = ct.match(/^\s*name\s*=\s*"([^"]+)"/m)?.[1] || d;
      const paths = [...ct.matchAll(/path\s*=\s*"([^"]+)"/g)].map((m) => path.normalize(path.join(d, m[1])));
      crates.push({ name, dir: d, kind: 'cargo', paths });
    }
    const byDir = new Map(crates.map((c) => [path.normalize(c.dir), c.name]));
    for (const c of crates) pkgs.push({ name: c.name, dir: c.dir, kind: 'cargo', deps: [...new Set(c.paths.map((p) => byDir.get(p)).filter(Boolean))] });
  }
  for (const g of detectGo(root)) pkgs.push(g);
  for (const g of detectPython(root)) pkgs.push(g);
  const names = new Set(pkgs.map((p) => p.name));
  for (const p of pkgs) p.deps = p.deps.filter((d) => names.has(d) && d !== p.name);
  if (!pkgs.length) pkgs.push({ name: 'repo', dir: '.', kind: 'repo', deps: [] });
  return pkgs;
}
const pkgOf = (file, pkgs) => pkgs.filter((p) => p.dir === '.' || file === p.dir || file.startsWith(p.dir + '/')).sort((a, b) => b.dir.length - a.dir.length)[0] || null;
const transitiveDeps = (pkgs, name, seen = new Set()) => { for (const d of pkgs.find((p) => p.name === name)?.deps || []) if (!seen.has(d)) { seen.add(d); transitiveDeps(pkgs, d, seen); } return seen; };
function topo(pkgs) { // dependencies first
  const out = [], mark = {};
  const visit = (n) => { if (mark[n]) return; mark[n] = 1; for (const d of pkgs.find((p) => p.name === n)?.deps || []) visit(d); out.push(n); };
  pkgs.forEach((p) => visit(p.name));
  return out;
}
const slugify = (s) => s.replace(/^@/, '').replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-|-$/g, '').toLowerCase();
const sizeLabel = (n) => (n <= 50 ? 'size/XS' : n <= 150 ? 'size/S' : n <= 400 ? 'size/M' : n <= 800 ? 'size/L' : 'size/XL');

// CODEOWNERS: gitignore-shaped patterns, last match per file wins, then the union across the slice's files.
function codeownerPattern(pat) {
  let anchored = pat.startsWith('/');
  if (anchored) pat = pat.slice(1);
  const dirOnly = pat.endsWith('/');
  if (dirOnly) pat = pat.slice(0, -1);
  const anywhere = !anchored && !pat.includes('/');
  let r = '';
  for (let i = 0; i < pat.length; i++) {
    const c = pat[i];
    if (c === '*') { if (pat[i + 1] === '*') { r += '.*'; i++; if (pat[i + 1] === '/') i++; } else r += '[^/]*'; }
    else if (c === '?') r += '[^/]';
    else r += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  if (anywhere) return new RegExp(`(^|/)${r}(/|$)`);
  if (dirOnly) return new RegExp(`^${r}(/|$)`);
  return new RegExp(`^${r}(/.*)?$`);
}
function loadCodeowners(root) {
  const file = ['.github/CODEOWNERS', 'CODEOWNERS', 'docs/CODEOWNERS'].map((c) => path.join(root, c)).find((f) => fs.existsSync(f));
  if (!file) return [];
  const rules = [];
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const parts = t.split(/\s+/);
    const owners = parts.slice(1).filter((o) => o.startsWith('@'));
    if (owners.length) rules.push({ re: codeownerPattern(parts[0]), owners });
  }
  return rules;
}
function ownersFor(root, files) {
  const rules = loadCodeowners(root);
  const out = [], seen = new Set();
  for (const f of files) {
    let owners = [];
    for (const rule of rules) if (rule.re.test(f)) owners = rule.owners;
    for (const o of owners) {
      const name = o.replace(/^@/, '');
      if (!seen.has(name)) { seen.add(name); out.push(name); }
    }
  }
  return out;
}
function sliceFiles(plan, s) {
  const st = getState(s.id);
  const base = st.base || baseRef(plan);
  if (st.branch && tryGit(['rev-parse', '--verify', '-q', st.branch])) {
    const out = tryGit(['diff', '--name-only', '--no-renames', `${base}...${st.branch}`]);
    if (out) return out.split('\n').filter(Boolean);
  }
  return [...(s.paths || []), ...(s.allowRoot || [])];
}
function githubSlug() {
  const url = tryGit(['remote', 'get-url', 'origin']) || '';
  const m = url.match(/github\.com[:/]([^/\s]+)\/([^/\s]+?)(?:\.git)?$/);
  return m ? `${m[1]}/${m[2]}` : null;
}
function prNumber(pr) {
  const m = String(pr).match(/\/pull\/(\d+)/);
  return m ? m[1] : String(pr);
}
function publishOrder(plan, ids) {
  const want = new Set(ids), seen = new Set(), out = [];
  const visit = (id) => {
    if (seen.has(id)) return;
    seen.add(id);
    const s = plan.slices.find((x) => x.id === id);
    for (const d of s?.dependsOn || []) if (want.has(d)) visit(d);
    if (want.has(id)) out.push(id);
  };
  for (const id of ids) visit(id);
  return out;
}
function isReady(plan, s) {
  const st = getState(s.id).status;
  if (st !== 'planned' && st !== 'abandoned') return false;
  return (s.dependsOn || []).every((d) => ['merged', 'verified', 'published'].includes(getState(d).status));
}

// ---------- commands ----------
const commands = {};

commands.help = () => console.log(`rp.mjs — reviewable-prs helper
  packages [--json]                      workspace packages, dependency edges, topological order
  init-plan --source <branch> [--base b] draft plan.json from an existing branch (agent fills sentences)
  check [--source <branch>]              validate plan (ownership, order, budget, lossless coverage)
  ready                                  slices that can start now (planned or abandoned, deps satisfied)
  start <id> [--owner A] [--again]       claim the slice, create or resume its worktree
  heartbeat <id> --owner A               renew a claim so a long edit is not treated as a crash
  recover [--owner A] [--ttl N]          release a dead worker's claim; --ttl 0 releases every stale claim
  handoff [id]                           contract, claim, problems, review comments, and the next command
  done <id> [--out-of-scope "..."]...    ownership + size check, run verify, keep prior out-of-scope notes
  feedback [--fixture file]              route review comments to the owning slice (gh, or a JSON fixture)
  sync [--no-feedback]                   refresh PR state, run feedback, print merge order and who is behind
  status [--json]                        table of every slice (state lives in <git-common-dir>/reviewable-prs)
  verify-lossless --source <branch>      every changed file in source equals its owning slice branch
  conflicts                              pairwise merge-tree between slice branches (and vs base)
  order                                  merge order: parents first, lockfile rows marked REGENERATE
  rebase <id> [--owner A]                rebase the slice worktree onto the base, or onto its unmerged parent
  reviewers <id>                         CODEOWNERS for the slice's files (last matching rule wins)
  pr-body <id>                           print the PR body for a slice
  publish [ids...] [--execute]           dry-run by default; --execute pushes, opens or updates DRAFT PRs
  refresh [--execute]                    rewrite sibling tables on open PRs (dry-run unless --execute)
  guard --base <ref> [--head HEAD]       CI check: single package, size budget, labels, sticky PR comment`);

commands.packages = ({ flags }) => {
  const pk = detectPackages(TOP());
  const order = topo(pk);
  if (flags.json) return console.log(JSON.stringify({ packages: pk, order }, null, 2));
  for (const n of order) { const p = pk.find((x) => x.name === n); console.log(`${p.name}\t${p.dir}\t${p.kind}\tdeps: ${p.deps.join(', ') || '-'}`); }
};

commands['init-plan'] = ({ flags }) => {
  const source = flags.source || die('--source <branch> required');
  const base = baseRef({}, flags);
  const root = TOP(), pk = detectPackages(root), order = topo(pk);
  const files = git(['diff', '--name-only', '--no-renames', `${base}...${source}`]).split('\n').filter(Boolean);
  const attr = attrGenerated(files, root);
  const groups = new Map(), rootFiles = [], generated = [];
  for (const f of files) {
    if (kindOf(f, attr) === 'generated') { generated.push(f); continue; }
    const p = pkgOf(f, pk);
    if (!p || p.dir === '.' && pk.length > 1) rootFiles.push(f); else (groups.get(p.name) || groups.set(p.name, []).get(p.name)).push(f);
  }
  const slices = [...groups.keys()].sort((a, b) => order.indexOf(a) - order.indexOf(b)).map((name, i) => {
    const p = pk.find((x) => x.name === name);
    return {
      id: `s${i + 1}`, sentence: 'TODO: one sentence a reviewer could repeat', package: name, concern: 'TODO(behavior|refactor|docs)',
      paths: [p.dir === '.' ? '**' : `${p.dir}/**`], allowRoot: [], out: [], verify: 'TODO: narrowest command',
      dependsOn: [], dependsBecause: '',
    };
  });
  const plan = { version: 1, base: base.replace(/^origin\//, ''), source, budget: { maxLogicLines: 400, maxFiles: 25 }, slices,
    unassigned: { rootFiles, generated, note: 'Assign each rootFiles entry to exactly one slice via allowRoot, or drop it from the change. Generated files follow the slice that changes the manifest.' } };
  writeJson(PLAN(), plan);
  console.log(`wrote ${PLAN()}\n${slices.length} package slices, ${rootFiles.length} root files to assign, ${generated.length} generated files`);
};

function validate(plan, flags) {
  const errors = [], warns = [];
  const root = TOP(), pk = detectPackages(root), order = topo(pk);
  const ids = new Set();
  const maxLogic = plan.budget?.maxLogicLines ?? 400;
  for (const s of plan.slices) {
    if (ids.has(s.id)) errors.push(`${s.id}: duplicate id`); ids.add(s.id);
    const at = `slice ${s.id}`;
    if (!s.sentence || /^TODO/i.test(s.sentence)) errors.push(`${at}: sentence missing`);
    if (!['behavior', 'refactor', 'docs'].includes(s.concern)) errors.push(`${at}: concern must be behavior|refactor|docs`);
    if (!s.verify || /^TODO/i.test(s.verify)) errors.push(`${at}: verify command missing`);
    if (!pk.some((p) => p.name === s.package)) errors.push(`${at}: package "${s.package}" is not a workspace member (${pk.map((p) => p.name).join(', ')})`);
    if (!s.paths?.length) errors.push(`${at}: no owned paths`);
    const dir = pk.find((p) => p.name === s.package)?.dir;
    if (dir && dir !== '.') for (const g of s.paths || []) if (!g.startsWith(dir + '/') && g !== dir) errors.push(`${at}: path "${g}" is outside package dir ${dir}; list it under allowRoot with a reason`);
    for (const d of s.dependsOn || []) {
      if (!plan.slices.some((x) => x.id === d)) errors.push(`${at}: dependsOn unknown slice ${d}`);
      if (!s.dependsBecause) errors.push(`${at}: dependsOn requires dependsBecause (the check that cannot pass)`);
      const parent = plan.slices.find((x) => x.id === d);
      if (parent && !transitiveDeps(pk, s.package).has(parent.package)) warns.push(`${at}: stacks on ${d}, but package ${s.package} does not depend on ${parent.package} in the workspace graph; stacking is probably unneeded`);
    }
  }
  // cycles
  const seen = {}, cyc = (id, stack = []) => { if (stack.includes(id)) { errors.push(`dependsOn cycle: ${[...stack, id].join(' -> ')}`); return; } if (seen[id]) return; seen[id] = 1; (plan.slices.find((x) => x.id === id)?.dependsOn || []).forEach((d) => cyc(d, [...stack, id])); };
  plan.slices.forEach((s) => cyc(s.id));
  // reading order must respect the package graph (dependencies first)
  const idx = (s) => order.indexOf(s.package);
  for (let i = 0; i < plan.slices.length; i++) for (let j = i + 1; j < plan.slices.length; j++) {
    const a = plan.slices[i], b = plan.slices[j];
    if (a.package !== b.package && transitiveDeps(pk, a.package).has(b.package)) warns.push(`order: ${a.id} (${a.package}) is read before ${b.id} (${b.package}) but depends on it; put the shared package first`);
  }
  // ownership coverage against the source branch
  const source = flags.source || plan.source;
  if (source) {
    const base = baseRef(plan, flags);
    const files = git(['diff', '--name-only', '--no-renames', `${base}...${source}`]).split('\n').filter(Boolean);
    const attr = attrGenerated(files, root);
    for (const f of files) {
      if (kindOf(f, attr) === 'generated') continue;
      const owners = plan.slices.filter((s) => matchesAny(f, [...(s.paths || []), ...(s.allowRoot || [])]));
      if (!owners.length) errors.push(`unassigned: ${f}`);
      else if (owners.length > 1) errors.push(`multiply owned: ${f} -> ${owners.map((o) => o.id).join(', ')}`);
    }
    const covered = files.filter((f) => kindOf(f, attr) !== 'generated').length;
    if (!errors.length) console.log(`coverage: all ${covered} non-generated changed files have exactly one owner`);
  }
  // actual branches that exist already
  for (const s of plan.slices) {
    const st = getState(s.id); if (!st.branch || !tryGit(['rev-parse', '--verify', '-q', st.branch])) continue;
    const base = baseRef(plan, flags);
    const stats = numstat(`${base}...${st.branch}`);
    const owned = stats.byFile.filter((f) => !matchesAny(f.file, [...(s.paths || []), ...(s.allowRoot || [])]) && f.kind !== 'generated');
    if (owned.length) errors.push(`slice ${s.id}: files outside ownership: ${owned.map((o) => o.file).join(', ')}`);
    if (stats.logic > maxLogic) errors.push(`slice ${s.id}: ${stats.logic} logic lines > budget ${maxLogic}; split it`);
    if (plan.budget?.maxFiles && stats.files > plan.budget.maxFiles) warns.push(`slice ${s.id}: ${stats.files} files > ${plan.budget.maxFiles}`);
  }
  return { errors, warns };
}

commands.check = ({ flags }) => {
  const { errors, warns } = validate(loadPlan(), flags);
  warns.forEach((w) => console.log(`warn: ${w}`));
  errors.forEach((e) => console.log(`ERROR: ${e}`));
  console.log(errors.length ? `\nplan INVALID (${errors.length} errors, ${warns.length} warnings)` : `plan OK (${warns.length} warnings)`);
  process.exit(errors.length ? 1 : 0);
};

commands.ready = () => {
  const plan = loadPlan();
  for (const s of plan.slices) if (isReady(plan, s)) console.log(s.id);
};

function ensureWorktree(wt, branch, from) {
  tryGit(['worktree', 'prune']);
  if (fs.existsSync(wt) && fs.existsSync(path.join(wt, '.git'))) {
    const cur = tryGit(['rev-parse', '--abbrev-ref', 'HEAD'], wt);
    if (cur && cur !== 'HEAD' && cur !== branch) die(`worktree ${wt} is on ${cur}, not ${branch}`);
    return;
  }
  if (fs.existsSync(wt)) die(`worktree path ${wt} exists but is not a worktree; remove it and run \`rp start\` again`);
  if (tryGit(['rev-parse', '--verify', '-q', `refs/heads/${branch}`])) git(['worktree', 'add', wt, branch]);
  else git(['worktree', 'add', '-b', branch, wt, from]);
}

commands.start = ({ pos, flags }) => {
  const plan = loadPlan(), s = plan.slices.find((x) => x.id === pos[0]) || die('unknown slice id');
  const st0 = getState(s.id);
  const open = new Set(['planned', 'abandoned', 'blocked', 'changes-requested', 'in-progress']);
  if (!open.has(st0.status) && !flags.again) die(`slice ${s.id} is ${st0.status}; pass --again to resume it`);
  const owner = ownerOf(flags);
  takeClaim(s.id, owner, ttlOf(flags));
  const root = TOP();
  if (!flags['no-fetch']) tryGit(['fetch', 'origin']);
  const unmet = (s.dependsOn || []).map((id) => ({ id, st: getState(id) })).filter((x) => x.st.status !== 'merged');
  if (unmet.length > 1) console.error(`rp: ${s.id} has ${unmet.length} unmerged parents; branching from ${unmet[0].id} only`);
  const stack = unmet[0];
  const from = stack ? (stack.st.branch || die(`parent ${stack.id} has no branch yet`)) : baseRef(plan, flags);
  const branch = st0.branch || `rp/${s.id}-${slugify(s.package)}`;
  const wt = st0.worktree || path.resolve(root, '..', '.rp-worktrees', path.basename(root), s.id);
  ensureWorktree(wt, branch, from);
  const state = setState(s.id, { status: 'in-progress', branch, worktree: wt, base: baseRef(plan, flags), from, stacksOn: stack ? stack.id : null, owner });
  console.error(`rp: claimed ${s.id} as ${owner}`);
  console.log(JSON.stringify({ id: s.id, worktree: wt, branch, from, stacksOn: state.stacksOn, owner, resumed: st0.status !== 'planned', sentence: s.sentence, package: s.package, paths: s.paths, allowRoot: s.allowRoot, out: s.out, verify: s.verify, status: state.status }, null, 2));
};

commands.heartbeat = ({ pos, flags }) => {
  const id = pos[0] || die('slice id required');
  if (!loadPlan().slices.some((s) => s.id === id)) die('unknown slice id');
  const owner = ownerOf(flags);
  takeClaim(id, owner, ttlOf(flags));
  console.log(`${id} heartbeat ${owner}`);
};

commands.recover = ({ flags }) => {
  const plan = loadPlan();
  const ttl = ttlOf(flags);
  const named = flags.owner && flags.owner !== true;
  let n = 0;
  for (const s of plan.slices) {
    const file = claimFile(s.id);
    if (!fs.existsSync(file)) continue;
    const claim = readJson(file, null);
    if (named && claim?.owner !== flags.owner) continue;
    if (!named && claimLive(claim, ttl)) continue;
    const st = getState(s.id);
    if (st.status === 'in-progress') {
      const base = st.base || baseRef(plan, flags);
      const commits = st.branch && tryGit(['rev-list', '--count', `${base}..${st.branch}`]);
      const next = Number(commits) > 0 ? 'abandoned' : 'planned';
      setState(s.id, { status: next, recoveredFrom: claim?.owner || null });
      console.log(`released ${s.id} from ${claim?.owner || '?'} → ${next}`);
    } else console.log(`released claim on ${s.id} (status ${st.status} unchanged)`);
    fs.rmSync(file, { force: true });
    n++;
  }
  if (!n) console.log('nothing to recover');
  const needs = plan.slices.filter((s) => ['abandoned', 'changes-requested', 'blocked'].includes(getState(s.id).status));
  if (needs.length) console.log(`needs a worker: ${needs.map((s) => s.id).join(', ')}`);
};

function nextStep(s, st) {
  if (st.status === 'merged' || st.status === 'closed') return 'nothing local; the pull request is finished';
  if (st.status === 'planned' || st.status === 'abandoned') return `rp start ${s.id} --owner <you>`;
  if (st.status === 'verified') return `rp publish ${s.id}   # dry run; --execute only after the user asks`;
  if (st.status === 'changes-requested' || st.status === 'blocked' || st.status === 'in-progress') return `edit ${st.worktree || 'the worktree'}, commit, then rp done ${s.id}`;
  if (st.status === 'published') return `rp sync, then rp feedback; fix only this slice`;
  return 'rp status';
}
commands.handoff = ({ pos }) => {
  const plan = loadPlan();
  const slices = pos.length ? pos.map((id) => plan.slices.find((s) => s.id === id) || die(`unknown slice ${id}`)) : plan.slices;
  for (const s of slices) {
    const st = getState(s.id);
    const claim = fs.existsSync(claimFile(s.id)) ? readJson(claimFile(s.id), null) : null;
    const comments = st.comments || [];
    console.log([
      `# ${s.id} (${st.status})`,
      `sentence: ${s.sentence}`,
      `package: ${s.package}`,
      `paths: ${(s.paths || []).join(', ') || '-'}`,
      `allowRoot: ${(s.allowRoot || []).join(', ') || '-'}`,
      `out: ${(s.out || []).join(', ') || '-'}`,
      `verify: ${s.verify}`,
      `branch: ${st.branch || '-'}`,
      `worktree: ${st.worktree || '-'}`,
      `base: ${st.base || plan.base}`,
      `stacks on: ${st.stacksOn || '-'}`,
      `pr: ${st.pr || '-'}`,
      `claim: ${claim ? `${claim.owner} @ ${claim.at}` : 'none'}`,
      `verify result: ${st.verify?.exit ?? '-'}`,
      `problems: ${(st.problems || []).join('; ') || '-'}`,
      `out of scope: ${(st.outOfScope || []).join('; ') || '-'}`,
      `review: ${st.reviewDecision || '-'}`,
      ...comments.map((c) => `comment ${c.outside ? 'OUTSIDE ' : ''}${c.path || '-'}: ${c.body}`),
      `next: ${nextStep(s, st)}`,
    ].join('\n'));
    console.log('');
  }
};

commands.done = ({ pos, flags }) => {
  const plan = loadPlan(), s = plan.slices.find((x) => x.id === pos[0]) || die('unknown slice id');
  const st = getState(s.id); if (!st.worktree) die('slice not started (rp start)');
  const owner = ownerOf(flags);
  takeClaim(s.id, owner, ttlOf(flags));
  const wt = st.worktree, problems = [];
  if (git(['status', '--porcelain'], wt)) problems.push('uncommitted changes in the worktree');
  const cmp = st.stacksOn ? st.from : st.base;
  if (!Number(git(['rev-list', '--count', `${cmp}..HEAD`], wt))) problems.push('no commits on the slice branch');
  const stats = numstat(`${cmp}...HEAD`, wt);
  const stray = stats.byFile.filter((f) => f.kind !== 'generated' && !matchesAny(f.file, [...s.paths, ...(s.allowRoot || [])]));
  if (stray.length) problems.push(`files outside ownership: ${stray.map((f) => f.file).join(', ')}`);
  const max = plan.budget?.maxLogicLines ?? 400;
  if (stats.logic > max) problems.push(`${stats.logic} logic lines exceeds budget ${max}: split the slice`);
  let verify = { cmd: s.verify, exit: null };
  if (!problems.length || flags['verify-anyway']) {
    console.error(`$ ${s.verify}  (in ${wt})`);
    const r = spawnSync(s.verify, { shell: true, cwd: wt, stdio: 'inherit' });
    verify = { cmd: s.verify, exit: r.status, sha: git(['rev-parse', 'HEAD'], wt), at: new Date().toISOString() };
    if (r.status !== 0) problems.push(`verify exited ${r.status}`);
  }
  const outOfScope = flags['out-of-scope'] !== undefined ? asList(flags['out-of-scope']) : (st.outOfScope || []);
  const out = setState(s.id, { status: problems.length ? 'blocked' : 'verified', problems, verify, stats: { logic: stats.logic, tests: stats.tests, docs: stats.docs, generated: stats.generated, files: stats.files, generatedFiles: stats.generatedFiles, top: stats.byFile.filter((f) => f.kind === 'logic').sort((a, b) => b.lines - a.lines).slice(0, 3).map((f) => f.file) }, outOfScope, head: git(['rev-parse', 'HEAD'], wt) });
  if (!problems.length) releaseClaim(s.id, owner);
  console.log(JSON.stringify({ id: s.id, status: out.status, problems, stats: out.stats, outOfScope: out.outOfScope }, null, 2));
  process.exit(problems.length ? 1 : 0);
};

commands.status = ({ flags }) => {
  const plan = loadPlan();
  const rows = plan.slices.map((s) => { const st = getState(s.id); return { id: s.id, package: s.package, status: st.status, logic: st.stats?.logic ?? '', verify: st.verify?.exit ?? '', pr: st.pr || '', review: st.reviewDecision || '', dependsOn: (s.dependsOn || []).join(',') }; });
  if (flags.json) return console.log(JSON.stringify(rows, null, 2));
  console.table(rows);
};

commands['verify-lossless'] = ({ flags }) => {
  const plan = loadPlan(), source = flags.source || plan.source || die('--source required');
  const base = baseRef(plan, flags), root = TOP();
  const mb = git(['merge-base', base, source]);
  const rows = git(['diff', '--name-status', '--no-renames', mb, source]).split('\n').filter(Boolean).map((l) => l.split('\t'));
  const attr = attrGenerated(rows.map((r) => r[1]), root);
  let bad = 0, skipped = 0, ok = 0;
  for (const [, f] of rows) {
    if (kindOf(f, attr) === 'generated') { skipped++; continue; }
    const owner = plan.slices.find((s) => matchesAny(f, [...s.paths, ...(s.allowRoot || [])]));
    const br = owner && getState(owner.id).branch;
    if (!owner || !br) { console.log(`MISSING  ${f} (${owner ? `slice ${owner.id} has no branch` : 'no owner'})`); bad++; continue; }
    const want = tryGit(['rev-parse', `${source}:${f}`]), have = tryGit(['rev-parse', `${br}:${f}`]);
    if (want !== have) { console.log(`DIFFERS  ${f} (slice ${owner.id})`); bad++; } else ok++;
  }
  console.log(`${ok} files identical to ${source}, ${bad} problems, ${skipped} generated files not compared (regenerate the lockfile after all slices merge)`);
  process.exit(bad ? 1 : 0);
};

commands.conflicts = ({ flags }) => {
  const plan = loadPlan(), base = baseRef(plan, flags);
  const live = plan.slices.map((s) => ({ s, br: getState(s.id).branch })).filter((x) => x.br && tryGit(['rev-parse', '--verify', '-q', x.br]));
  let hard = 0;
  const probe = (a, b, label) => {
    const r = spawnSync('git', ['merge-tree', '--write-tree', '--name-only', '--no-messages', a, b], { encoding: 'utf8' });
    if (r.status === 0) return;
    const files = r.stdout.split('\n').slice(1).filter(Boolean);
    const onlyLocks = files.length && files.every((f) => LOCKFILE.test(f));
    console.log(`${onlyLocks ? 'REGENERATE' : 'CONFLICT  '} ${label}: ${files.join(', ')}`);
    if (!onlyLocks) hard++;
  };
  for (const { s, br } of live) probe(base, br, `${s.id} vs ${base} (stale? rebase the slice)`);
  for (let i = 0; i < live.length; i++) for (let j = i + 1; j < live.length; j++) probe(live[i].br, live[j].br, `${live[i].s.id} x ${live[j].s.id}`);
  console.log(hard ? `${hard} real conflicts: fix ownership (a file must have one owner) or rebase` : 'no conflicts between slices (lockfile-only conflicts are fixed by regenerating after merge)');
  process.exit(hard ? 1 : 0);
};

function prBody(plan, s) {
  const st = getState(s.id), k = st.stats || {};
  const n = plan.slices.length, i = plan.slices.findIndex((x) => x.id === s.id) + 1;
  const sib = plan.slices.map((x, j) => {
    const xs = getState(x.id);
    const rel = x.dependsOn?.length ? `stacks on ${x.dependsOn.join(',')}` : 'independent';
    return `| ${j + 1} | ${x.id === s.id ? '**this PR**' : x.sentence} | \`${x.package}\` | ${xs.pr || '-'} | ${rel} | ${xs.status || 'planned'} |`;
  });
  const parentPr = st.stacksOn ? getState(st.stacksOn).pr : null;
  return [
    `## ${s.sentence}`, '', `**Package:** \`${s.package}\` · **Concern:** ${s.concern} · **Slice ${i} of ${n}**`, '',
    '### Review guide',
    `- Size: **${k.logic ?? '?'} logic** + ${k.tests ?? '?'} test + ${k.docs ?? '?'} docs lines in ${k.files ?? '?'} files (budget ${plan.budget?.maxLogicLines ?? 400} logic lines).`,
    k.top?.length ? `- Start with: ${k.top.map((f) => `\`${f}\``).join(', ')}, then the tests.` : '',
    k.generatedFiles?.length ? `- Not counted (generated, do not read): ${k.generatedFiles.map((f) => `\`${f}\``).join(', ')}.` : '',
    s.allowRoot?.length ? `- Outside the package, on purpose: ${s.allowRoot.map((f) => `\`${f}\``).join(', ')}.` : '',
    '', '### Verification', st.verify?.cmd ? `\`${st.verify.cmd}\` → exit ${st.verify.exit}${st.verify.sha ? ` at \`${st.verify.sha.slice(0, 9)}\`` : ''}` : '_not run_', '',
    '### Left out on purpose', ...(st.outOfScope?.length ? st.outOfScope.map((o) => `- ${o}`) : ['- Nothing noted.']), '',
    '### Sibling slices (all cut from the same base)', '| # | Slice | Package | PR | Relation | State |', '|---|---|---|---|---|---|', ...sib, '',
    parentPr ? `Depends on ${parentPr}` : '', '',
    '### Reviewer checklist', '- [ ] The title is true for the whole diff, and the diff does nothing else',
    `- [ ] Nothing outside \`${s.paths.join('`, `')}\`${s.allowRoot?.length ? ` except the files listed above` : ''}`,
    '- [ ] Tests cover the sentence', '- [ ] No drive-by formatting, renames or comment sweeps',
  ].filter((l) => l !== null).join('\n').replace(/\n{3,}/g, '\n\n');
}
commands['pr-body'] = ({ pos }) => { const plan = loadPlan(); console.log(prBody(plan, plan.slices.find((x) => x.id === pos[0]) || die('unknown slice id'))); };

function refreshBodies(plan, exec) {
  const tmp = fs.mkdtempSync(path.join(DATA(), 'body-'));
  let n = 0;
  for (const s of plan.slices) {
    const st = getState(s.id);
    if (!st.pr || st.status === 'merged' || st.status === 'closed') continue;
    const f = path.join(tmp, `${s.id}.md`);
    fs.writeFileSync(f, prBody(plan, s));
    const args = ['pr', 'edit', st.pr, '--body-file', f];
    console.log(`${exec ? '$' : '[dry-run]'} gh ${args.map((a) => (/\s/.test(a) ? JSON.stringify(a) : a)).join(' ')}`);
    if (exec) run('gh', args);
    n++;
  }
  if (!n) console.log('no open pull requests to refresh');
  return n;
}
commands.refresh = ({ flags }) => { refreshBodies(loadPlan(), !!flags.execute); };

commands.publish = ({ pos, flags }) => {
  const plan = loadPlan();
  const ids = publishOrder(plan, pos.length ? pos : plan.slices.map((s) => s.id));
  const exec = !!flags.execute;
  const tmp = fs.mkdtempSync(path.join(DATA(), 'body-'));
  const sh = (cmd, args) => { console.log(`${exec ? '$' : '[dry-run]'} ${cmd} ${args.map((a) => (/\s/.test(a) ? JSON.stringify(a) : a)).join(' ')}`); return exec ? run(cmd, args) : ''; };
  for (const id of ids) {
    const s = plan.slices.find((x) => x.id === id) || die(`unknown slice ${id}`), st = getState(id);
    if (st.status !== 'verified' && st.status !== 'published') die(`${id} is ${st.status}; only verified slices are published`);
    for (const d of s.dependsOn || []) {
      const parent = getState(d);
      if (parent.status === 'merged') continue;
      if (!parent.pr && !ids.includes(d)) die(`${id} stacks on ${d}, which has no pull request; publish ${d} first`);
    }
    const f = path.join(tmp, `${id}.md`);
    fs.writeFileSync(f, prBody(plan, s));
    const explicit = asList(flags.reviewer).map((r) => String(r).replace(/^@/, ''));
    const reviewers = flags['no-reviewers'] ? [] : (explicit.length ? explicit : ownersFor(TOP(), sliceFiles(plan, s)));
    const labels = ['reviewable-slice', `pkg:${slugify(s.package)}`, sizeLabel(st.stats?.logic ?? 0)];
    if (exec) for (const l of labels) try { run('gh', ['label', 'create', l, '--force']); } catch { /* label creation is best effort */ }
    sh('git', ['push', '-u', 'origin', st.branch]);
    const base = st.stacksOn && getState(st.stacksOn).status !== 'merged' ? getState(st.stacksOn).branch : plan.base;
    if (st.pr) sh('gh', ['pr', 'edit', st.pr, '--title', s.sentence, '--body-file', f]);
    else {
      const url = sh('gh', ['pr', 'create', '--draft', '--base', base, '--head', st.branch, '--title', s.sentence, '--body-file', f, ...labels.flatMap((l) => ['--label', l]), ...reviewers.flatMap((r) => ['--reviewer', r])]);
      if (exec) setState(id, { status: 'published', pr: url.split('\n').filter(Boolean).pop() });
    }
  }
  if (exec) refreshBodies(loadPlan(), true);
  console.log(exec ? 'published as drafts; mark ready only when the user asks' : '\ndry run only. Re-run with --execute after the user said to publish.');
};

function applyFeedback(plan, byId) {
  for (const s of plan.slices) {
    const pack = byId[s.id];
    if (!pack) continue;
    const owned = [...(s.paths || []), ...(s.allowRoot || [])];
    const comments = (pack.comments || []).map((c) => ({
      path: c.path || '', body: c.body || '', user: c.user || '', url: c.url || '',
      outside: c.path ? !matchesAny(c.path, owned) : false,
    }));
    const decision = pack.decision || '';
    const st = getState(s.id);
    let status = st.status;
    const actionable = decision === 'CHANGES_REQUESTED' || comments.length > 0;
    if (actionable && ['published', 'verified', 'changes-requested'].includes(status)) status = 'changes-requested';
    setState(s.id, { reviewDecision: decision || st.reviewDecision || '', comments, status });
    const outside = comments.filter((c) => c.outside).length;
    console.log(`${s.id}\t${status}\t${decision || '-'}\t${comments.length} comment(s)${outside ? ` (${outside} outside ownership)` : ''}`);
    for (const c of comments) console.log(`  ${c.outside ? 'OUTSIDE ' : ''}${c.path}: ${c.body}`);
  }
}
commands.feedback = ({ flags }) => {
  const plan = loadPlan();
  if (flags.fixture) {
    const fix = readJson(flags.fixture);
    applyFeedback(plan, fix.slices || fix);
    return;
  }
  const slug = githubSlug();
  const published = plan.slices.filter((s) => getState(s.id).pr);
  if (!published.length) { console.log('no published pull requests; nothing to fetch'); return; }
  for (const s of published) {
    const num = prNumber(getState(s.id).pr);
    let decision = '';
    try { decision = JSON.parse(run('gh', ['pr', 'view', num, '--json', 'reviewDecision'])).reviewDecision || ''; }
    catch (e) { console.log(`${s.id}: gh unavailable (${String(e.message).split('\n')[0]})`); continue; }
    let comments = [];
    if (!slug) console.log(`${s.id}: origin is not a GitHub remote; review decision only`);
    else {
      try {
        const raw = JSON.parse(run('gh', ['api', `repos/${slug}/pulls/${num}/comments`]) || '[]');
        comments = (Array.isArray(raw) ? raw : []).map((c) => ({ path: c.path, body: c.body, user: c.user?.login || '', url: c.html_url || '' }));
      } catch (e) { console.log(`${s.id}: comments skipped (${String(e.message).split('\n')[0]})`); }
    }
    applyFeedback(plan, { [s.id]: { decision, comments } });
  }
};

commands.order = () => {
  const plan = loadPlan();
  for (const id of publishOrder(plan, plan.slices.map((s) => s.id))) {
    const s = plan.slices.find((x) => x.id === id);
    const st = getState(id);
    const locks = [...new Set([...(st.stats?.generatedFiles || []), ...(s.allowRoot || [])])].filter((f) => LOCKFILE.test(f));
    const rel = (s.dependsOn || []).length ? `after ${s.dependsOn.join(',')}` : 'any time';
    console.log(`${id}\t${st.status}\t${s.package}\t${rel}${locks.length ? `\tREGENERATE ${locks.join(',')}` : ''}`);
  }
  console.log('merge in this order; a REGENERATE row must rebuild its lockfile after the previous slice lands');
};

commands.rebase = ({ pos, flags }) => {
  const plan = loadPlan(), s = plan.slices.find((x) => x.id === pos[0]) || die('unknown slice id');
  const st = getState(s.id);
  if (!st.worktree) die('slice not started (rp start)');
  const owner = ownerOf(flags);
  takeClaim(s.id, owner, ttlOf(flags));
  if (!flags['no-fetch']) tryGit(['fetch', 'origin']);
  const parent = st.stacksOn ? getState(st.stacksOn) : null;
  const onto = parent && parent.status !== 'merged' ? (parent.branch || die(`parent ${st.stacksOn} has no branch`)) : baseRef(plan, flags);
  console.error(`$ git rebase ${onto}  (in ${st.worktree})`);
  const r = spawnSync('git', ['rebase', onto], { cwd: st.worktree, encoding: 'utf8' });
  if (r.stdout) process.stderr.write(r.stdout);
  if (r.stderr) process.stderr.write(r.stderr);
  if (r.status !== 0) {
    const files = (tryGit(['diff', '--name-only', '--diff-filter=U'], st.worktree) || '').split('\n').filter(Boolean);
    const onlyLocks = files.length > 0 && files.every((f) => LOCKFILE.test(f));
    setState(s.id, { status: 'blocked', problems: [`rebase onto ${onto} conflicted${files.length ? `: ${files.join(', ')}` : ''}`], rebase: { onto, conflicted: files, onlyLocks } });
    console.log(onlyLocks ? `REGENERATE ${files.join(', ')}` : `CONFLICT ${files.join(', ') || '(see rebase output)'}`);
    console.log('rebase stopped in the worktree. Fix, then git rebase --continue and rp done. Lockfiles are regenerated, not hand-merged. git rebase --abort abandons the rebase.');
    process.exit(1);
  }
  setState(s.id, { status: 'in-progress', rebasedOnto: onto, problems: [] });
  console.log(`rebased ${s.id} onto ${onto}; run rp done ${s.id}`);
};

commands.reviewers = ({ pos }) => {
  const plan = loadPlan(), s = plan.slices.find((x) => x.id === pos[0]) || die('unknown slice id');
  const owners = ownersFor(TOP(), sliceFiles(plan, s));
  console.log(owners.length ? owners.join('\n') : '(no CODEOWNERS match)');
};

commands.sync = ({ flags }) => {
  const plan = loadPlan(), base = baseRef(plan, flags);
  if (!flags['no-fetch']) tryGit(['fetch', 'origin']);
  for (const s of plan.slices) {
    const st = getState(s.id); if (!st.pr) continue;
    let info;
    try { info = JSON.parse(run('gh', ['pr', 'view', prNumber(st.pr), '--json', 'state,mergedAt,reviewDecision,isDraft'])); }
    catch { console.log(`${s.id}: gh unavailable`); continue; }
    const status = info.mergedAt ? 'merged' : info.state === 'CLOSED' ? 'closed' : st.status;
    const patch = {};
    if (status !== st.status) patch.status = status;
    if (info.reviewDecision) patch.reviewDecision = info.reviewDecision;
    if (Object.keys(patch).length) setState(s.id, patch);
    const shown = patch.status || st.status;
    const behind = st.branch && shown !== 'merged' && shown !== 'closed' && tryGit(['rev-list', '--count', `${st.branch}..${base}`]);
    const bits = [s.id, shown, info.reviewDecision || 'no review yet', info.isDraft ? 'draft' : 'ready'];
    if (behind && Number(behind) > 0) bits.push(`behind base by ${behind}; rp rebase ${s.id}`);
    console.log(bits.join('\t'));
  }
  if (!flags['no-feedback']) commands.feedback({ flags });
  console.log('merge order:');
  commands.order();
  const ready = loadPlan().slices.filter((s) => isReady(loadPlan(), s));
  if (ready.length) console.log(`now startable: ${ready.map((s) => s.id).join(', ')}`);
  const resume = loadPlan().slices.filter((s) => getState(s.id).status === 'changes-requested');
  if (resume.length) console.log(`review feedback waiting: ${resume.map((s) => s.id).join(', ')}`);
  console.log('sibling tables: rp refresh  (rp refresh --execute updates the pull request bodies)');
};

commands.guard = ({ flags }) => {
  const base = flags.base || die('--base required'), head = flags.head || 'HEAD';
  const max = +(flags['max-logic'] || 400), hard = +(flags['hard-max'] || 800);
  const root = TOP(), pk = detectPackages(root);
  const stats = numstat(`${base}...${head}`);
  const touched = new Set(), rootish = [];
  for (const f of stats.byFile) { if (f.kind === 'generated') continue; const p = pkgOf(f.file, pk); if (!p || p.dir === '.' && pk.length > 1) rootish.push(f.file); else touched.add(p.name); }
  const override = process.env.RP_OVERRIDE === 'true';
  const problems = [];
  if (touched.size > 1) problems.push(`touches ${touched.size} packages (${[...touched].join(', ')}); one package per PR`);
  if (stats.logic > hard) problems.push(`${stats.logic} logic lines is over the hard limit ${hard}`);
  const warns = [];
  if (stats.logic > max && stats.logic <= hard) warns.push(`${stats.logic} logic lines is over the ${max} budget`);
  if (rootish.length > 3) warns.push(`${rootish.length} root-level files changed: ${rootish.slice(0, 5).join(', ')}`);
  const label = sizeLabel(stats.logic);
  const md = [`### reviewable-prs guard`, `| packages | logic | tests | docs | generated (ignored) | label |`, `|---|---|---|---|---|---|`,
    `| ${[...touched].join(', ') || '-'} | ${stats.logic} | ${stats.tests} | ${stats.docs} | ${stats.generated} | \`${label}\` |`, '',
    ...problems.map((p) => `- ❌ ${p}`), ...warns.map((w) => `- ⚠️ ${w}`), override && problems.length ? '- override label present: not failing' : ''].join('\n');
  console.log(md);
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, md + '\n');
  if (flags.comment) postGuardComment(md);
  if (flags.label && process.env.PR_NUMBER) {
    try { for (const l of [label, ...[...touched].map((t) => `pkg:${slugify(t)}`)]) { run('gh', ['label', 'create', l, '--force']); run('gh', ['pr', 'edit', process.env.PR_NUMBER, '--add-label', l]); } }
    catch (e) { console.log(`label step skipped: ${String(e.message).split('\n')[0]}`); }
  }
  process.exit(problems.length && !override ? 1 : 0);
};

function postGuardComment(md) {
  if (!process.env.PR_NUMBER) return;
  const marker = '<!-- reviewable-prs-guard -->';
  const body = `${marker}\n${md}\n`;
  const n = String(process.env.PR_NUMBER);
  let id = '';
  try {
    const out = run('gh', ['api', '--paginate', `repos/{owner}/{repo}/issues/${n}/comments`, '--jq', `.[] | select(.body | contains("${marker}")) | .id`]);
    id = out.split('\n').map((s) => s.trim()).filter((s) => /^\d+$/.test(s)).pop() || '';
  } catch { id = ''; }
  try {
    if (id) run('gh', ['api', '--method', 'PATCH', `repos/{owner}/{repo}/issues/comments/${id}`, '-f', `body=${body}`]);
    else run('gh', ['pr', 'comment', n, '--body', body]);
  } catch (e) { console.log(`comment step skipped: ${String(e.message).split('\n')[0]}`); }
}

// ---------- main ----------
if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('rp.mjs')) {
  const { pos, flags } = parseArgs(process.argv.slice(2));
  const cmd = pos.shift() || 'help';
  if (!commands[cmd]) die(`unknown command "${cmd}" (try help)`);
  try { commands[cmd]({ pos, flags }); } catch (e) { die(e.stderr ? `${e.message}\n${e.stderr}` : e.message, 3); }
}
