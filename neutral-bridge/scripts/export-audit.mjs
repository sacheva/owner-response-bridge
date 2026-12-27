import {readFileSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';

const expected=[
  '.github/workflows/neutral-bridge-ci.yml',
  '.github/workflows/neutral-bridge-worker.yml',
  'neutral-bridge/EXPORT_ALLOWLIST.json',
  'neutral-bridge/README.md',
  'neutral-bridge/docs/runbook.md',
  'neutral-bridge/src/protocol.mjs',
  'neutral-bridge/src/crypto-journal.mjs',
  'neutral-bridge/src/journal.mjs',
  'neutral-bridge/src/engine.mjs',
  'neutral-bridge/src/adapters/telegram.mjs',
  'neutral-bridge/src/adapters/github-app.mjs',
  'neutral-bridge/src/adapters/github-state.mjs',
  'neutral-bridge/src/adapters/github-run.mjs',
  'neutral-bridge/worker.mjs',
  'neutral-bridge/test/crypto.test.mjs',
  'neutral-bridge/test/engine.test.mjs',
  'neutral-bridge/test/journal.test.mjs',
  'neutral-bridge/test/adapters.test.mjs',
  'neutral-bridge/scripts/export-audit.mjs'
].sort();

function fail(code){process.stderr.write(code+'\n');process.exit(1);}
const revision=process.argv[2];
if(!/^[0-9a-f]{40}$/.test(revision||'')) fail('EXPORT_REVISION_INVALID');
const listed=JSON.parse(readFileSync('neutral-bridge/EXPORT_ALLOWLIST.json','utf8'));
if(!Array.isArray(listed)||JSON.stringify([...listed].sort())!==JSON.stringify(expected))
  fail('EXPORT_ALLOWLIST_MISMATCH');

const forbidden=[
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\b[0-9]{6,}:[A-Za-z0-9_-]{20,}\b/
];
const allowedHosts=new Set(['api.github.com','api.telegram.org']);
for(const path of expected){
  const row=execFileSync('git',['ls-tree',revision,'--',path],{encoding:'utf8'}).trim();
  const match=/^(100644|100755) blob ([0-9a-f]{40})\t(.+)$/.exec(row);
  if(!match||match[3]!==path) fail('EXPORT_FILE_NOT_REGULAR_'+path);
  const bytes=execFileSync('git',['show',revision+':'+path],{maxBuffer:2*1024*1024});
  const text=bytes.toString('utf8');
  for(const pattern of forbidden) if(pattern.test(text)) fail('EXPORT_FORBIDDEN_CONTENT_'+path);
  const urls=[...text.matchAll(/https:\/\/([A-Za-z0-9.-]+)/g)].map(x=>x[1].toLowerCase());
  if(urls.some(host=>!allowedHosts.has(host))) fail('EXPORT_EXTERNAL_HOST_'+path);
}
const tracked=execFileSync('git',['ls-tree','-r','--name-only',revision,'--','neutral-bridge'],{encoding:'utf8'})
  .split('\n').filter(Boolean).sort();
const expectedNeutral=expected.filter(p=>p.startsWith('neutral-bridge/')).sort();
if(JSON.stringify(tracked)!==JSON.stringify(expectedNeutral)) fail('EXPORT_UNLISTED_NEUTRAL_FILE');
const archive=execFileSync('git',['archive','--format=tar',revision,...expected],{maxBuffer:20*1024*1024});
const digest=createHash('sha256').update(archive).digest('hex');
process.stdout.write('NEUTRAL_EXPORT_AUDIT PASS\n');
process.stdout.write('files='+expected.length+'\n');
process.stdout.write('archive_sha256='+digest+'\n');
