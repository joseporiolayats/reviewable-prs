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
echo "SMOKE OK"
