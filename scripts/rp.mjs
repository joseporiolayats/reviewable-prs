#!/usr/bin/env node
// rp.mjs — helper for the reviewable-prs skill. Zero dependencies (Node >= 18, git >= 2.38, gh optional).
// The agent does the thinking (what is a concern, what is the sentence); this script does the bookkeeping
// (workspace graph, ownership, size, lossless check, conflicts, per-slice state, PR bodies).
//
// Usage: node rp.mjs <command> [options]      (run `node rp.mjs help`)
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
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
const writeJson = (f, o) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify(o, null, 2) + '\n'); };

const loadPlan = () => { const p = readJson(PLAN()); if (!p) die(`no plan at ${PLAN()} (run \`rp init-plan\` or write it)`); return p; };
const stateFile = (id) => path.join(STATE_DIR(), `${id}.json`);
const getState = (id) => readJson(stateFile(id), { id, status: 'planned' });
const setState = (id, patch) => { const s = { ...getState(id), ...patch, id, updatedAt: new Date().toISOString() }; writeJson(stateFile(id), s); return s; };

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

function numstat(range, cwd) {
  const out = git(['diff', '--numstat', '--no-renames', range], cwd);
  const files = out ? out.split('\n').map((l) => { const [a, d, ...f] = l.split('\t'); return { file: f.join('\t'), added: a === '-' ? 0 : +a, deleted: d === '-' ? 0 : +d }; }) : [];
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
  if (fs.existsSync(cargo)) { // best effort: [workspace] members + path dependencies
    const txt = fs.readFileSync(cargo, 'utf8');
    const mem = txt.match(/members\s*=\s*\[([^\]]*)\]/s);
    if (mem) for (const g of [...mem[1].matchAll(/"([^"]+)"/g)].map((m) => m[1])) for (const d of expandMember(root, g)) {
      const t = path.join(root, d, 'Cargo.toml'); if (!fs.existsSync(t)) continue;
      const ct = fs.readFileSync(t, 'utf8');
      const name = ct.match(/^\s*name\s*=\s*"([^"]+)"/m)?.[1] || d;
      pkgs.push({ name, dir: d, kind: 'cargo', deps: [...ct.matchAll(/^\s*([\w-]+)\s*=\s*\{[^}]*path\s*=/gm)].map((m) => m[1]) });
    }
  }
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

// ---------- commands ----------
const commands = {};

commands.help = () => console.log(`rp.mjs — reviewable-prs helper
  packages [--json]                      workspace packages, dependency edges, topological order
  init-plan --source <branch> [--base b] draft plan.json from an existing branch (agent fills sentences)
  check [--source <branch>]              validate plan (ownership, order, budget, lossless coverage)
  ready                                  slices that can start now (no unmet depends-on)
  start <id> [--no-fetch]                create worktree + branch for a slice, mark in-progress
  done <id> [--out-of-scope "..."]...    ownership + size check, run verify, write handoff, mark verified|blocked
  sync                                   refresh PR state via gh (merged/closed), show what is behind base or newly startable
  status [--json]                        table of every slice (state lives in <git-common-dir>/reviewable-prs)
  verify-lossless --source <branch>      every changed file in source equals its owning slice branch
  conflicts                              pairwise merge-tree between slice branches (and vs base)
  pr-body <id>                           print the PR body for a slice
  publish [ids...] [--execute]           dry-run by default; --execute pushes + opens DRAFT PRs (needs user approval)
  guard --base <ref> [--head HEAD]       CI check: single package, size budget, labels, step summary`);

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
  const done = new Set(plan.slices.filter((s) => ['merged'].includes(getState(s.id).status)).map((s) => s.id));
  for (const s of plan.slices) {
    const st = getState(s.id).status;
    if (st !== 'planned') continue;
    const unmet = (s.dependsOn || []).filter((d) => !done.has(d) && !['verified', 'published'].includes(getState(d).status));
    if (!unmet.length) console.log(s.id);
  }
};

commands.start = ({ pos, flags }) => {
  const plan = loadPlan(), s = plan.slices.find((x) => x.id === pos[0]) || die('unknown slice id');
  const root = TOP();
  if (!flags['no-fetch']) tryGit(['fetch', 'origin']);
  const parent = s.dependsOn?.length ? getState(s.dependsOn[0]) : null;
  const from = parent ? (parent.branch || die(`parent ${s.dependsOn[0]} has no branch yet`)) : baseRef(plan, flags);
  const branch = `rp/${s.id}-${slugify(s.package)}`;
  const wt = path.resolve(root, '..', '.rp-worktrees', path.basename(root), s.id);
  if (!fs.existsSync(wt)) git(['worktree', 'add', '-b', branch, wt, from]);
  setState(s.id, { status: 'in-progress', branch, worktree: wt, base: baseRef(plan, flags), from, stacksOn: parent ? s.dependsOn[0] : null });
  console.log(JSON.stringify({ id: s.id, worktree: wt, branch, from, sentence: s.sentence, package: s.package, paths: s.paths, allowRoot: s.allowRoot, out: s.out, verify: s.verify }, null, 2));
};

commands.done = ({ pos, flags }) => {
  const plan = loadPlan(), s = plan.slices.find((x) => x.id === pos[0]) || die('unknown slice id');
  const st = getState(s.id); if (!st.worktree) die('slice not started (rp start)');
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
  const out = setState(s.id, { status: problems.length ? 'blocked' : 'verified', problems, verify, stats: { logic: stats.logic, tests: stats.tests, docs: stats.docs, generated: stats.generated, files: stats.files, generatedFiles: stats.generatedFiles, top: stats.byFile.filter((f) => f.kind === 'logic').sort((a, b) => b.lines - a.lines).slice(0, 3).map((f) => f.file) }, outOfScope: asList(flags['out-of-scope']), head: git(['rev-parse', 'HEAD'], wt) });
  console.log(JSON.stringify({ id: s.id, status: out.status, problems, stats: out.stats, outOfScope: out.outOfScope }, null, 2));
  process.exit(problems.length ? 1 : 0);
};

commands.status = ({ flags }) => {
  const plan = loadPlan();
  const rows = plan.slices.map((s) => { const st = getState(s.id); return { id: s.id, package: s.package, status: st.status, logic: st.stats?.logic ?? '', verify: st.verify?.exit ?? '', pr: st.pr || '', dependsOn: (s.dependsOn || []).join(',') }; });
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
  const sib = plan.slices.map((x, j) => { const xs = getState(x.id); return `| ${j + 1} | ${x.id === s.id ? '**this PR**' : x.sentence} | \`${x.package}\` | ${xs.pr || '-'} | ${x.dependsOn?.length ? `stacks on ${x.dependsOn.join(',')}` : 'independent'} |`; });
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
    '### Sibling slices (all cut from the same base)', '| # | Slice | Package | PR | Relation |', '|---|---|---|---|---|', ...sib, '',
    parentPr ? `Depends on ${parentPr}` : '', '',
    '### Reviewer checklist', '- [ ] The title is true for the whole diff, and the diff does nothing else',
    `- [ ] Nothing outside \`${s.paths.join('`, `')}\`${s.allowRoot?.length ? ` except the files listed above` : ''}`,
    '- [ ] Tests cover the sentence', '- [ ] No drive-by formatting, renames or comment sweeps',
  ].filter((l) => l !== null).join('\n').replace(/\n{3,}/g, '\n\n');
}
commands['pr-body'] = ({ pos }) => { const plan = loadPlan(); console.log(prBody(plan, plan.slices.find((x) => x.id === pos[0]) || die('unknown slice id'))); };

commands.publish = ({ pos, flags }) => {
  const plan = loadPlan(), ids = pos.length ? pos : plan.slices.map((s) => s.id);
  const exec = !!flags.execute;
  const tmp = fs.mkdtempSync(path.join(DATA(), 'body-'));
  const sh = (cmd, args) => { console.log(`${exec ? '$' : '[dry-run]'} ${cmd} ${args.map((a) => (/\s/.test(a) ? JSON.stringify(a) : a)).join(' ')}`); return exec ? run(cmd, args) : ''; };
  for (const id of ids) {
    const s = plan.slices.find((x) => x.id === id) || die(`unknown slice ${id}`), st = getState(id);
    if (st.status !== 'verified' && st.status !== 'published') die(`${id} is ${st.status}; only verified slices are published`);
    const f = path.join(tmp, `${id}.md`); fs.writeFileSync(f, prBody(plan, s));
    const labels = ['reviewable-slice', `pkg:${slugify(s.package)}`, sizeLabel(st.stats?.logic ?? 0)];
    if (exec) for (const l of labels) try { run('gh', ['label', 'create', l, '--force']); } catch { /* label creation is best effort */ }
    sh('git', ['push', '-u', 'origin', st.branch]);
    const base = st.stacksOn ? getState(st.stacksOn).branch : plan.base;
    const url = sh('gh', ['pr', 'create', '--draft', '--base', base, '--head', st.branch, '--title', s.sentence, '--body-file', f, ...labels.flatMap((l) => ['--label', l]), ...asList(flags.reviewer).flatMap((r) => ['--reviewer', r])]);
    if (exec) setState(id, { status: 'published', pr: url.split('\n').pop() });
  }
  if (exec) for (const id of ids) { // second pass: sibling table now has every PR link
    const s = plan.slices.find((x) => x.id === id); const f = path.join(tmp, `${id}.md`); fs.writeFileSync(f, prBody(plan, s));
    run('gh', ['pr', 'edit', getState(id).pr, '--body-file', f]);
  }
  console.log(exec ? 'published as drafts; mark ready only when the user asks' : '\ndry run only. Re-run with --execute after the user said to publish.');
};

commands.sync = () => { // after upstream merges: refresh PR state, report what needs attention
  const plan = loadPlan(), base = baseRef(plan);
  tryGit(['fetch', 'origin']);
  for (const s of plan.slices) {
    const st = getState(s.id); if (!st.pr) continue;
    let info; try { info = JSON.parse(run('gh', ['pr', 'view', st.pr, '--json', 'state,mergedAt,reviewDecision,isDraft'])); } catch { console.log(`${s.id}: gh unavailable`); continue; }
    const status = info.mergedAt ? 'merged' : info.state === 'CLOSED' ? 'closed' : st.status;
    if (status !== st.status) setState(s.id, { status });
    const behind = st.branch && tryGit(['rev-list', '--count', `${st.branch}..${base}`]);
    console.log(`${s.id}\t${status}\t${info.reviewDecision || 'no review yet'}\t${info.isDraft ? 'draft' : 'ready'}\t${behind && status !== 'merged' ? `behind base by ${behind}` : ''}`);
  }
  const ready = plan.slices.filter((s) => getState(s.id).status === 'planned' && (s.dependsOn || []).every((d) => getState(d).status === 'merged'));
  if (ready.length) console.log(`now startable: ${ready.map((s) => s.id).join(', ')}`);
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
  if (flags.label && process.env.PR_NUMBER) {
    try { for (const l of [label, ...[...touched].map((t) => `pkg:${slugify(t)}`)]) { run('gh', ['label', 'create', l, '--force']); run('gh', ['pr', 'edit', process.env.PR_NUMBER, '--add-label', l]); } }
    catch (e) { console.log(`label step skipped: ${String(e.message).split('\n')[0]}`); }
  }
  process.exit(problems.length && !override ? 1 : 0);
};

// ---------- main ----------
if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('rp.mjs')) {
  const { pos, flags } = parseArgs(process.argv.slice(2));
  const cmd = pos.shift() || 'help';
  if (!commands[cmd]) die(`unknown command "${cmd}" (try help)`);
  try { commands[cmd]({ pos, flags }); } catch (e) { die(e.stderr ? `${e.message}\n${e.stderr}` : e.message, 3); }
}
