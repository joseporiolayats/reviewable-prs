#!/usr/bin/env bash
# Smoke test on a synthetic pnpm monorepo with a local bare "origin". Never touches the network.
set -euo pipefail
RP="node $(cd "$(dirname "$0")/.." && pwd)/scripts/rp.mjs"
T=$(mktemp -d); cd "$T"
git init -q --bare origin.git
git clone -q origin.git repo 2>/dev/null; cd repo
git config user.email t@t; git config user.name t; git checkout -q -b main
printf 'packages:\n  - "packages/*"\n' > pnpm-workspace.yaml
echo '{"name":"root","private":true}' > package.json
mkdir -p packages/core packages/app packages/docs
echo '{"name":"@x/core","version":"1.0.0"}' > packages/core/package.json
echo '{"name":"@x/app","version":"1.0.0","dependencies":{"@x/core":"workspace:*"}}' > packages/app/package.json
echo '{"name":"@x/docs","version":"1.0.0"}' > packages/docs/package.json
echo 'export const a = 1' > packages/core/index.js; echo 'lock1' > pnpm-lock.yaml
echo 'import {a} from "@x/core"' > packages/app/index.js
git add -A; git commit -qm init; git push -q -u origin main
git checkout -q -b feature/big
seq 1 120 | sed 's/^/export const c/;s/$/ = 1/' >> packages/core/index.js
echo 'export const b = 2' >> packages/app/index.js
mkdir -p packages/app/test; seq 1 30 | sed 's/^/test(1)\n/' > packages/app/test/a.test.js
echo '# hi' > packages/docs/README.md
echo 'lock2' >> pnpm-lock.yaml
git add -A; git commit -qm big; git push -q -u origin feature/big
git checkout -q main

echo "--- packages"; $RP packages
echo "--- init-plan"; $RP init-plan --source feature/big
# agent fills the plan:
node - <<'JS'
const fs=require('fs'),cp=require('child_process');
const f=cp.execSync('git rev-parse --path-format=absolute --git-common-dir',{encoding:'utf8'}).trim()+'/reviewable-prs/plan.json';
const p=JSON.parse(fs.readFileSync(f));
const sent={'@x/core':'Add 120 exported constants to core','@x/app':'Export b from app','@x/docs':'Document the repo'};
for(const s of p.slices){s.sentence=sent[s.package];s.concern=s.package==='@x/docs'?'docs':'behavior';s.verify='true';}
p.slices.find(s=>s.package==='@x/core').allowRoot=['pnpm-lock.yaml'];
fs.writeFileSync(f,JSON.stringify(p,null,2));
JS
echo "--- check (expect OK)"; $RP check
echo "--- ready"; $RP ready
for id in s1 s2 s3; do
  wt=$($RP start $id | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).worktree))')
  (cd "$wt"; git config user.email t@t; git config user.name t
   case $id in
     s1) git checkout -q feature/big -- packages/core/index.js pnpm-lock.yaml ;;
     s2) git checkout -q feature/big -- packages/app ;;
     s3) git checkout -q feature/big -- packages/docs ;;
   esac
   git add -A; git commit -qm "slice $id")
  $RP done $id --out-of-scope "saw an unrelated typo in $id" >/dev/null
done
echo "--- status"; $RP status
echo "--- verify-lossless"; $RP verify-lossless --source feature/big
echo "--- conflicts"; $RP conflicts
echo "--- pr-body s2"; $RP pr-body s2
echo "--- publish (dry run)"; $RP publish s1 | head -4
echo "--- guard on the big branch (expect fail: 3 packages)"; (cd "$T/repo" && $RP guard --base origin/main --head feature/big) && { echo "guard should have failed"; exit 1; } || echo "guard failed as expected"
echo "--- guard on a slice"; $RP guard --base origin/main --head rp/s2-x-app
echo "--- negative: stray file in slice s2 must block"
WT2="$T/.rp-worktrees/repo/s2"
(cd "$WT2"; echo x > packages/core/stray.js; git add -A; git commit -qm stray)
$RP done s2 >/dev/null 2>&1 && { echo "done should have blocked"; exit 1; } || echo "blocked as expected: $($RP status --json | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).find(r=>r.id=="s2").status))')"
echo "--- negative: lockfile-only conflict is reported as REGENERATE"
(cd "$WT2"; git reset -q --hard HEAD~1; echo lockA >> pnpm-lock.yaml; git commit -qam lockA)
(cd "$T/.rp-worktrees/repo/s3"; echo lockB >> pnpm-lock.yaml; git commit -qam lockB)
$RP conflicts || true
echo "SMOKE OK (base)"

json_field() { node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s); console.log(j[process.argv[1]])})' "$1"; }

echo "=== coordination"
D=$(mktemp -d)
git init -q --bare "$D/origin.git"
git clone -q "$D/origin.git" "$D/repo" 2>/dev/null
cd "$D/repo"
git config user.email t@t; git config user.name t; git checkout -q -b main
printf 'packages:\n  - "packages/*"\n' > pnpm-workspace.yaml
echo '{"name":"root","private":true}' > package.json
mkdir -p packages/core packages/app packages/docs
echo '{"name":"@x/core","version":"1.0.0"}' > packages/core/package.json
echo '{"name":"@x/app","version":"1.0.0","dependencies":{"@x/core":"workspace:*"}}' > packages/app/package.json
echo '{"name":"@x/docs","version":"1.0.0"}' > packages/docs/package.json
echo 'export const a = 1' > packages/core/index.js
echo 'import {a} from "@x/core"' > packages/app/index.js
echo 'lock' > pnpm-lock.yaml
git add -A; git commit -qm init; git push -q -u origin main
git checkout -q -b feature/big
echo 'export const c = 3' >> packages/core/index.js
echo 'export const b = 2' >> packages/app/index.js
echo '# hi' > packages/docs/README.md
git add -A; git commit -qm big; git checkout -q main
$RP init-plan --source feature/big >/dev/null
node - <<'JS'
const fs=require('fs'),cp=require('child_process');
const f=cp.execSync('git rev-parse --path-format=absolute --git-common-dir',{encoding:'utf8'}).trim()+'/reviewable-prs/plan.json';
const p=JSON.parse(fs.readFileSync(f));
const sent={'@x/core':'Add c to core','@x/app':'Export b from app','@x/docs':'Document the repo'};
for(const s of p.slices){s.sentence=sent[s.package];s.concern=s.package==='@x/docs'?'docs':'behavior';s.verify='true';}
p.slices.find(s=>s.package==='@x/core').allowRoot=['pnpm-lock.yaml'];
fs.writeFileSync(f,JSON.stringify(p,null,2));
JS
$RP check >/dev/null
WT1=$($RP start s1 --owner alice | json_field worktree)
if $RP start s1 --owner bob >/dev/null 2>&1; then echo "bob should have been refused"; exit 1; fi
echo "ok: live claim blocks a second owner"
$RP heartbeat s1 --owner alice | grep -q 'heartbeat alice'
if $RP heartbeat s1 --owner bob >/dev/null 2>&1; then echo "bob heartbeat should have failed"; exit 1; fi
echo "ok: heartbeat renews only the owner"
$RP recover --owner alice | grep -q 'released s1 from alice → planned'
echo "ok: recover releases a worker that exited before any commit"
$RP start s1 --owner alice >/dev/null
(cd "$WT1"; git checkout -q feature/big -- packages/core/index.js; git add -A; git commit -qm s1)
$RP done s1 --owner alice --out-of-scope "keep me" >/dev/null
$RP done s1 --owner alice >/dev/null
$RP handoff s1 | grep -q 'keep me'
echo "ok: rp done keeps out-of-scope notes"
WT2=$($RP start s2 --owner alice | json_field worktree)
(cd "$WT2"; git checkout -q feature/big -- packages/app; git add -A; git commit -qm s2)
$RP done s2 --owner alice >/dev/null
mkdir -p .github
cat > .github/CODEOWNERS << 'EOF'
# last match wins
* @nobody
/packages/app/** @app-owner
/packages/core/** @core-owner @platform/team
EOF
$RP reviewers s1 > "$D/rev-s1"
grep -qx 'core-owner' "$D/rev-s1"
grep -qx 'platform/team' "$D/rev-s1"
if grep -qx 'nobody' "$D/rev-s1"; then echo "s1 should not fall through to *"; exit 1; fi
$RP reviewers s2 > "$D/rev-s2"
grep -qx 'app-owner' "$D/rev-s2"
if grep -qx 'nobody' "$D/rev-s2"; then echo "s2 should not fall through to *"; exit 1; fi
echo "ok: CODEOWNERS last-match"
node - <<'JS'
const fs=require('fs'),cp=require('child_process');
const f=cp.execSync('git rev-parse --path-format=absolute --git-common-dir',{encoding:'utf8'}).trim()+'/reviewable-prs/plan.json';
const p=JSON.parse(fs.readFileSync(f));
const s2=p.slices.find(s=>s.id==='s2');
s2.dependsOn=['s1']; s2.dependsBecause='publish order only';
fs.writeFileSync(f,JSON.stringify(p,null,2));
JS
$RP order > "$D/order.txt"
head -1 "$D/order.txt" | grep -q $'^s1\t'
grep -q 'REGENERATE pnpm-lock.yaml' "$D/order.txt"
echo "ok: merge order puts the parent first and marks the lockfile"
mkdir -p "$D/bin" "$D/views"
export GH_LOG="$D/gh.log" GH_DIR="$D/views"
cat > "$D/bin/gh" << 'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "$GH_LOG"
if [[ "$1" == "pr" && "$2" == "create" ]]; then
  prev=""
  head=""
  for a in "$@"; do
    if [[ "$prev" == "--head" ]]; then head="$a"; fi
    prev="$a"
  done
  echo "https://example.test/${head}"
fi
if [[ "$1" == "pr" && "$2" == "view" ]]; then
  sel=""
  for a in "$@"; do
    case "$a" in
      *s1*) sel=s1 ;;
      *s2*) sel=s2 ;;
    esac
  done
  if [[ -n "$sel" && -f "$GH_DIR/$sel.json" ]]; then cat "$GH_DIR/$sel.json"
  else echo '{"state":"OPEN","mergedAt":null,"reviewDecision":"","isDraft":true}'; fi
fi
if [[ "$1" == "api" ]]; then echo '[]'; fi
exit 0
EOF
chmod +x "$D/bin/gh"
export PATH="$D/bin:$PATH"
: > "$GH_LOG"
$RP publish s2 s1 --execute > "$D/publish.out"
node -e '
const fs=require("fs");
const lines=fs.readFileSync(process.env.GH_LOG,"utf8").split("\n").filter(l=>l.includes("pr create"));
if(lines.length!==2) { console.error("expected 2 pr create, got", lines); process.exit(1); }
if(!lines[0].includes("rp/s1-")) { console.error("parent was not published first", lines[0]); process.exit(1); }
if(!lines[1].includes("rp/s2-")) { console.error("child was not second", lines[1]); process.exit(1); }
if(!lines[0].includes("--reviewer core-owner") || !lines[0].includes("--reviewer platform/team")) { console.error("s1 reviewers", lines[0]); process.exit(1); }
if(!lines[1].includes("--reviewer app-owner")) { console.error("s2 reviewers", lines[1]); process.exit(1); }
const edits=fs.readFileSync(process.env.GH_LOG,"utf8").split("\n").filter(l=>l.includes("pr edit"));
if(edits.length<2) { console.error("sibling refresh did not edit both pull requests", edits); process.exit(1); }
'
echo "ok: publish --execute opens parents first and requests CODEOWNERS"
$RP pr-body s1 | grep -q 'https://example.test/rp/s2-'
$RP pr-body s2 | grep -q 'https://example.test/rp/s1-'
echo "ok: sibling table has both pull request links"
: > "$GH_LOG"
$RP publish s1 --execute >/dev/null
if grep -q 'pr create' "$GH_LOG"; then echo "republish opened a second pull request"; exit 1; fi
grep -q 'pr edit' "$GH_LOG"
echo "ok: republish updates the existing pull request"
cat > "$D/fix.json" << 'EOF'
{"slices":{"s2":{"decision":"CHANGES_REQUESTED","comments":[
  {"path":"packages/app/index.js","body":"rename b","user":"ada"},
  {"path":"packages/core/index.js","body":"wrong slice","user":"ada"}
]}}}
EOF
$RP feedback --fixture "$D/fix.json" | grep -q 'OUTSIDE packages/core/index.js'
$RP handoff s2 | grep -q 'rename b'
$RP status --json | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const r=JSON.parse(s).find(x=>x.id==="s2"); if(r.status!=="changes-requested"){console.error(r); process.exit(1)}})'
echo "ok: feedback routes comments and marks the slice"
echo 'export const moved = 1' > packages/docs/moved.js
git add -A; git commit -qm 'main moves'; git push -q origin main
$RP rebase s2 --owner bob | grep -q 'rebased s2'
echo "ok: rebase onto moved main"
echo 'conflict' >> packages/app/index.js
git add -A; git commit -qm 'conflict with app'; git push -q origin main
if $RP rebase s2 --owner bob >/dev/null; then echo "rebase should have conflicted"; exit 1; fi
$RP status --json | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const r=JSON.parse(s).find(x=>x.id==="s2"); if(r.status!=="blocked"){console.error(r); process.exit(1)}})'
(cd "$WT2" && git rebase --abort)
echo "ok: rebase conflict blocks the slice"
printf '%s\n' '{"state":"MERGED","mergedAt":"2020-01-01T00:00:00Z","reviewDecision":"APPROVED","isDraft":false}' > "$D/views/s1.json"
printf '%s\n' '{"state":"OPEN","mergedAt":null,"reviewDecision":"CHANGES_REQUESTED","isDraft":true}' > "$D/views/s2.json"
sync_out=$($RP sync)
echo "$sync_out" | grep -q $'s1\tmerged'
echo "$sync_out" | grep -q 'sibling tables: rp refresh'
echo "$sync_out" | grep -q 'merge order:'
echo "ok: sync marks a merged pull request via gh"
: > "$GH_LOG"
PR_NUMBER=12 $RP guard --base origin/main --head rp/s1-x-core --comment --label >/dev/null
grep -q 'pr comment' "$GH_LOG"
grep -q 'reviewable-prs-guard' "$GH_LOG"
echo "ok: guard posts a sticky comment"
WT3=$($RP start s3 --owner carol | json_field worktree)
rm -rf "$WT3"
$RP start s3 --owner carol >/dev/null
test -f "$WT3/.git"
echo "ok: start recreates a worktree whose directory was removed"
$RP recover --owner carol | grep -q 'released s3 from carol → planned'
if $RP ready | grep -qx s3; then echo "ok: abandoned-or-planned slice is ready again"; else echo "s3 was not ready after recover"; exit 1; fi

echo "=== merged parent is cut from the base again"
ST=$(mktemp -d)
git init -q --bare "$ST/origin.git"
git clone -q "$ST/origin.git" "$ST/repo" 2>/dev/null
cd "$ST/repo"
git config user.email t@t; git config user.name t; git checkout -q -b main
printf 'packages:\n  - "packages/*"\n' > pnpm-workspace.yaml
echo '{"name":"root","private":true}' > package.json
mkdir -p packages/core packages/app
echo '{"name":"@x/core","version":"1.0.0"}' > packages/core/package.json
echo '{"name":"@x/app","version":"1.0.0","dependencies":{"@x/core":"workspace:*"}}' > packages/app/package.json
echo a > packages/core/index.js; echo b > packages/app/index.js
git add -A; git commit -qm init; git push -q -u origin main
git checkout -q -b feature/big
echo a2 >> packages/core/index.js; echo b2 >> packages/app/index.js
git add -A; git commit -qm big; git checkout -q main
$RP init-plan --source feature/big >/dev/null
node - <<'JS'
const fs=require('fs'),cp=require('child_process');
const f=cp.execSync('git rev-parse --path-format=absolute --git-common-dir',{encoding:'utf8'}).trim()+'/reviewable-prs/plan.json';
const p=JSON.parse(fs.readFileSync(f));
for(const s of p.slices){s.sentence='Change '+s.package;s.concern='behavior';s.verify='true';}
p.slices.find(s=>s.id==='s2').dependsOn=['s1'];
p.slices.find(s=>s.id==='s2').dependsBecause='app imports the unmerged core symbol';
fs.writeFileSync(f,JSON.stringify(p,null,2));
JS
WT1=$($RP start s1 --no-fetch --owner alice | json_field worktree)
(cd "$WT1"; git checkout -q feature/big -- packages/core; git add -A; git commit -qm s1)
$RP done s1 --owner alice >/dev/null
meta=$($RP start s2 --no-fetch --owner bob)
from=$(printf '%s\n' "$meta" | json_field from)
stack=$(printf '%s\n' "$meta" | json_field stacksOn)
child=$(printf '%s\n' "$meta" | json_field branch)
wt2=$(printf '%s\n' "$meta" | json_field worktree)
case "$from" in rp/s1-*) ;; *) echo "child should branch from parent, got $from"; exit 1 ;; esac
test "$stack" = s1
echo "ok: unmerged parent is the stack base"
git worktree remove -f "$wt2"
git branch -D "$child" >/dev/null
node - <<'JS'
const fs=require('fs'),cp=require('child_process');
const d=cp.execSync('git rev-parse --path-format=absolute --git-common-dir',{encoding:'utf8'}).trim();
const s1=JSON.parse(fs.readFileSync(d+'/reviewable-prs/state/s1.json'));
s1.status='merged';
fs.writeFileSync(d+'/reviewable-prs/state/s1.json', JSON.stringify(s1,null,2)+'\n');
fs.rmSync(d+'/reviewable-prs/state/s2.json', {force:true});
fs.rmSync(d+'/reviewable-prs/claims/s2.json', {force:true});
JS
echo moved >> README.md
git add -A; git commit -qm moved; git push -q origin main
from=$($RP start s2 --owner bob | json_field from)
stack=$($RP start s2 --owner bob | json_field stacksOn)
test "$from" = "origin/main"
test "$stack" = "null"
echo "ok: a merged parent is not reused as the base"

echo "=== workspace detection"
GW=$(mktemp -d); git init -q "$GW"; cd "$GW"
mkdir -p mod/core mod/app
printf 'go 1.22\n\nuse (\n\t./mod/core\n\t./mod/app\n)\n' > go.work
printf 'module example.com/core\n\ngo 1.22\n' > mod/core/go.mod
printf 'module example.com/app\n\ngo 1.22\n\nrequire example.com/core v0.0.0\n\nreplace example.com/core => ../core\n' > mod/app/go.mod
$RP packages | grep -q $'example.com/app\tmod/app\tgo\tdeps: example.com/core'
echo "ok: go.work modules"
NG=$(mktemp -d); git init -q "$NG"; cd "$NG"
mkdir -p a b
printf 'module example.com/a\n\ngo 1.22\n' > a/go.mod
printf 'module example.com/b\n\ngo 1.22\n\nrequire example.com/a v0.0.0\n' > b/go.mod
$RP packages | grep -q $'example.com/b\tb\tgo\tdeps: example.com/a'
echo "ok: two go.mod files without go.work"
SG=$(mktemp -d); git init -q "$SG"; cd "$SG"
printf 'module example.com/one\n\ngo 1.22\n' > go.mod
test "$($RP packages)" = $'repo\t.\trepo\tdeps: -'
echo "ok: a single go.mod stays one package"
PY=$(mktemp -d); git init -q "$PY"; cd "$PY"
mkdir -p packages/core packages/app
printf '[project]\nname = "root"\n\n[tool.uv.workspace]\nmembers = ["packages/*"]\n' > pyproject.toml
printf '[project]\nname = "pycore"\n' > packages/core/pyproject.toml
printf '[project]\nname = "pyapp"\n\n[tool.uv.sources]\npycore = { workspace = true }\n' > packages/app/pyproject.toml
$RP packages | grep -q $'pyapp\tpackages/app\tpython\tdeps: pycore'
echo "ok: uv workspace members"
SP=$(mktemp -d); git init -q "$SP"; cd "$SP"
printf '[project]\nname = "solo"\n' > pyproject.toml
test "$($RP packages)" = $'repo\t.\trepo\tdeps: -'
echo "ok: a pyproject without members stays one package"
CG=$(mktemp -d); git init -q "$CG"; cd "$CG"
mkdir -p crates/core crates/app
printf '[workspace]\nmembers = ["crates/core", "crates/app"]\n' > Cargo.toml
printf '[package]\nname = "core"\nversion = "0.1.0"\n' > crates/core/Cargo.toml
printf '[package]\nname = "app"\nversion = "0.1.0"\n\n[dependencies]\ncore = {\n  path = "../core"\n}\n' > crates/app/Cargo.toml
$RP packages | grep -q $'app\tcrates/app\tcargo\tdeps: core'
echo "ok: cargo path dependency split across lines"

echo "=== pure rename is not a second copy of the file"
RN=$(mktemp -d)
git init -q --bare "$RN/origin.git"
git clone -q "$RN/origin.git" "$RN/repo" 2>/dev/null
cd "$RN/repo"
git config user.email t@t; git config user.name t; git checkout -q -b main
mkdir -p packages/core
echo '{"name":"@x/core","version":"1.0.0"}' > packages/core/package.json
printf 'export const n = %s\n' 1 2 3 4 5 6 7 8 9 10 > packages/core/a.js
git add -A; git commit -qm init; git push -q -u origin main
git checkout -q -b feature/rename
git mv packages/core/a.js packages/core/b.js
git commit -qm mv
git checkout -q main
$RP init-plan --source feature/rename >/dev/null
node - <<'JS'
const fs=require('fs'),cp=require('child_process');
const f=cp.execSync('git rev-parse --path-format=absolute --git-common-dir',{encoding:'utf8'}).trim()+'/reviewable-prs/plan.json';
const p=JSON.parse(fs.readFileSync(f));
for(const s of p.slices){s.sentence='Rename a.js to b.js';s.concern='refactor';s.verify='true';}
fs.writeFileSync(f,JSON.stringify(p,null,2));
JS
wt=$($RP start s1 --no-fetch --owner alice | json_field worktree)
(cd "$wt"; git mv packages/core/a.js packages/core/b.js; git commit -qm rename)
$RP done s1 --owner alice >/dev/null
$RP status --json | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const r=JSON.parse(s).find(x=>x.id==="s1"); if(r.status!=="verified"){console.error(r); process.exit(1)}; if(Number(r.logic)!==0){console.error("rename counted as logic lines", r.logic); process.exit(1)}})'
echo "ok: pure rename stays inside the package and adds no logic lines"

echo "SMOKE OK"
