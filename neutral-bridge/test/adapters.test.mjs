import test from 'node:test';
import assert from 'node:assert/strict';
import {generateKeyPairSync,createHash} from 'node:crypto';
import {TelegramAdapter} from '../src/adapters/telegram.mjs';
import {GitHubAppIssueAdapter} from '../src/adapters/github-app.mjs';
import {GitHubStateAdapter} from '../src/adapters/github-state.mjs';
import {GitHubRunVerifier} from '../src/adapters/github-run.mjs';
import {validateQuestion} from '../src/protocol.mjs';

const response=(status,value)=>({ok:status>=200&&status<300,status,json:async()=>value});
test('Telegram adapter rejects webhook and never exposes queue reset methods',async()=>{
 const calls=[];
 const fetchImpl=async(url,options)=>{calls.push({url,options});const method=url.split('/').pop();
   if(method==='getMe')return response(200,{ok:true,result:{id:3,is_bot:true}});
   if(method==='getChat')return response(200,{ok:true,result:{id:5,type:'private'}});
   if(method==='getWebhookInfo')return response(200,{ok:true,result:{url:''}});
   if(method==='getUpdates')return response(200,{ok:true,result:[]});
   throw new Error('unexpected Telegram method');};
 const adapter=new TelegramAdapter({token:'123456:synthetic',identity:{botId:3,privateChatId:5},fetchImpl});
 assert.equal(await adapter.preflight(),true);
 await assert.rejects(()=>adapter.getUpdates(-1),e=>e.code==='CURSOR_INVALID');
 await adapter.getUpdates(0);
 assert.equal(calls.some(x=>x.url.includes('deleteWebhook')),false);
 assert.equal(calls.some(x=>JSON.stringify(x.options.body||'').includes('drop_pending_updates')),false);
});
test('Telegram preflight reports only fixed read-only method and failure class',async()=>{
 for(const [method,label] of [['getMe','GETME'],['getChat','GETCHAT'],['getWebhookInfo','GETWEBHOOKINFO']]){
   for(const [name,expected] of [['TimeoutError','TIMEOUT'],['TypeError','NETWORK']]){
     const adapter=new TelegramAdapter({token:'123456:synthetic',identity:{botId:3,privateChatId:5},
       fetchImpl:async url=>{
         assert.ok(url.endsWith('/'+method));
         throw Object.assign(new Error('UNSAFE_SECRET_TEXT'),{name});
       }});
     await assert.rejects(()=>adapter.call(method),e=>
       e.code==='TELEGRAM_PREFLIGHT_'+label+'_'+expected&&
       !String(e.message).includes('UNSAFE_SECRET_TEXT')&&!e.cause);
   }
   const adapter=new TelegramAdapter({token:'123456:synthetic',identity:{botId:3,privateChatId:5},
     fetchImpl:async()=>new Response('',{status:503})});
   await assert.rejects(()=>adapter.call(method),e=>e.code==='TELEGRAM_PREFLIGHT_'+label+'_HTTP');
 }
});
test('GitHub App adapter pins app, installation, bot and one private repository',async()=>{
 const {privateKey}=generateKeyPairSync('rsa',{modulusLength:2048});
 const comments=[];
 const app={id:11,slug:'neutral-bridge'};
 let bot={id:13,type:'Bot',login:'neutral-bridge[bot]'};
 const issueUrl='https://api.github.com/repos/private-owner/private-repo/issues/9';
 const fetchImpl=async(url,options={})=>{
   const u=new URL(url),path=u.pathname,method=options.method||'GET';
   if(path==='/app'){
     assert.match(options.headers.authorization,/^Bearer [\w-]+\.[\w-]+\.[\w-]+$/);
     return response(200,app);
   }
   if(path==='/installation')throw new Error('JWT installation endpoint forbidden');
   if(path==='/app/installations/12'){
     assert.match(options.headers.authorization,/^Bearer [\w-]+\.[\w-]+\.[\w-]+$/);
     return response(200,{id:12,app_id:11,permissions:{issues:'write',metadata:'read'}});
   }
   if(path==='/installation/repositories'){
     assert.equal(options.headers.authorization,'Bearer short-lived');
     return response(200,{total_count:1,repositories:[{id:14}]});
   }
   if(path==='/user/13'){
     assert.equal(options.headers.authorization,'Bearer short-lived');
     return response(200,bot);
   }
   if(path==='/app/installations/12/access_tokens'){
     assert.equal(method,'POST');
     assert.match(options.headers.authorization,/^Bearer [\w-]+\.[\w-]+\.[\w-]+$/);
     assert.deepEqual(JSON.parse(options.body),{repository_ids:[14],permissions:{issues:'write'}});
     return response(201,{token:'short-lived',expires_at:new Date(Date.now()+3600000).toISOString(),
     permissions:{issues:'write',metadata:'read'},repositories:[{id:14}]});}
   if(path==='/repos/private-owner/private-repo')return response(200,{id:14,full_name:'private-owner/private-repo',private:true,permissions:{push:false,admin:false,maintain:false,triage:false,pull:true}});
   if(path.endsWith('/issues/9/comments')&&method==='GET')return response(200,comments);
   if(path.endsWith('/issues/9/comments')&&method==='POST'){
     const body=JSON.parse(options.body).body;
     const row={id:55+comments.length,body,user:{id:13,type:'Bot'},issue_url:issueUrl};
     comments.push(row);return response(201,row);
   }
   if(path==='/repos/private-owner/private-repo/issues/comments/55')return response(200,comments[0]);
   throw new Error('unexpected GitHub App endpoint '+path);
 };
 const adapter=new GitHubAppIssueAdapter({appId:11,appBotUserId:13,installationId:12,
   repositoryOwner:'private-owner',repositoryName:'private-repo',repositoryId:14,issueNumber:9,
   ownerLogin:'owner-login',privateKey:privateKey.export({type:'pkcs8',format:'pem'}),fetchImpl});
 assert.equal((await adapter.verifyIdentity()).verified,true);
 for(const bad of [{id:99,type:'Bot',login:'neutral-bridge[bot]'},
   {id:13,type:'User',login:'neutral-bridge[bot]'},
   {id:13,type:'Bot',login:'other-app[bot]'}]){
   bot=bad;
   await assert.rejects(()=>adapter.verifyIdentity(),e=>e.code==='APP_BOT_IDENTITY_INVALID');
 }
 bot={id:13,type:'Bot',login:'neutral-bridge[bot]'};
 const receipt={correlation:'a'.repeat(32),decisionId:1,digest:'b'.repeat(64),epoch:2,intent:'CHOICE',
   option:'A',outcome:'SAVED',run:{attempt:1,runId:3,sha:'c'.repeat(40),workflowId:4},updateId:0,version:1};
 assert.equal(await adapter.appendReceipt(receipt),55);
 assert.equal(await adapter.appendReceipt(receipt),55);
 assert.equal(comments.length,1);
});
test('GitHub App question reader accepts exact trusted structured source only',async()=>{
 const {privateKey}=generateKeyPairSync('rsa',{modulusLength:2048});
 const updated='2026-12-18T10:00:00Z',expires=Math.floor(Date.parse(updated)/1000)+3600;
 const body='OWNER DECISION\n'+JSON.stringify({safe:true,scope:'reversible_project',question:'Выбрать вариант?',
   options:{A:'Первый',B:'Второй'},recommended:'A',consequences:'Изменение обратимо.',expires_at:expires});
 const comment={id:7,body,created_at:updated,updated_at:updated,author_association:'OWNER',
   user:{login:'owner-login',type:'User'},issue_url:'https://api.github.com/repos/p/r/issues/9'};
 const fetchImpl=async(url,options={})=>{
   const path=new URL(url).pathname;
   if(path==='/app')return response(200,{id:11,slug:'neutral-bridge'});
   if(path==='/app/installations/12')return response(200,{id:12,app_id:11,permissions:{issues:'write',metadata:'read'}});
   if(path==='/installation/repositories'){
     assert.equal(options.headers.authorization,'Bearer short-lived');
     return response(200,{total_count:1,repositories:[{id:14}]});
   }
   if(path==='/user/13'){
     assert.equal(options.headers.authorization,'Bearer short-lived');
     return response(200,{id:13,type:'Bot',login:'neutral-bridge[bot]'});
   }
   if(path==='/app/installations/12/access_tokens'){assert.deepEqual(JSON.parse(options.body).permissions,{issues:'write'});return response(201,{token:'short-lived',expires_at:new Date(Date.now()+3600000).toISOString(),
     permissions:{issues:'write',metadata:'read'},repositories:[{id:14}]});}
   if(path==='/repos/p/r')return response(200,{id:14,full_name:'p/r',private:true,permissions:{push:false,admin:false,maintain:false,triage:false,pull:true}});
   if(path.endsWith('/issues/9/comments'))return response(200,[comment]);
   throw new Error('unexpected endpoint '+path);
 };
 const adapter=new GitHubAppIssueAdapter({appId:11,appBotUserId:13,installationId:12,
   repositoryOwner:'p',repositoryName:'r',repositoryId:14,issueNumber:9,ownerLogin:'owner-login',
   privateKey:privateKey.export({type:'pkcs8',format:'pem'}),fetchImpl});
 const [question]=await adapter.getOpenQuestions(Math.floor(Date.parse(updated)/1000)+10);
 assert.equal(question.id,7);assert.deepEqual(question.options,['A','B']);
 assert.match(question.prompt,/Ответьте кодом варианта/);
 assert.deepEqual(await adapter.getOpenQuestions(expires+1),[]);
 const longQuestion={safe:true,scope:'reversible_project',question:'Q'.repeat(400),
   options:Object.fromEntries('ABCDEFGH'.split('').map(k=>[k,k.repeat(200)])),recommended:'A',
   consequences:'C'.repeat(400),expires_at:expires};
 comment.body='OWNER DECISION\n'+JSON.stringify(longQuestion);
 const [full]=await adapter.getOpenQuestions(Math.floor(Date.parse(updated)/1000)+10);
 assert.ok(full.prompt.length>1000&&full.prompt.length<=3000);
 assert.equal(validateQuestion(full,Math.floor(Date.parse(updated)/1000)+10).id,7);
});
test('read-only review rejects edited source, replaced receipt or duplicate correlation',async()=>{
 const {privateKey}=generateKeyPairSync('rsa',{modulusLength:2048});
 const updated='2026-12-18T10:00:00Z',issueUrl='https://api.github.com/repos/neutral/solo/issues/9';
 const sourceBody='OWNER DECISION\n'+JSON.stringify({safe:true,scope:'reversible_project',
   question:'One choice?',options:{A:'Yes'},recommended:'A',consequences:'None',
   expires_at:1893456000});
 const source={id:7,body:sourceBody,updated_at:updated,author_association:'OWNER',
   user:{login:'owner-login',type:'User'},issue_url:issueUrl};
 const payload={correlation:'a'.repeat(32),decisionId:7,
   digest:createHash('sha256').update(sourceBody).digest('hex'),
   epoch:1,intent:'CHOICE',option:'A',outcome:'SAVED',
   run:{attempt:1,runId:3,sha:'c'.repeat(40),workflowId:4},
   updateId:0,version:Math.floor(Date.parse(updated)/1000)};
 const keys=['correlation','decisionId','digest','epoch','intent','option','outcome','run','updateId','version'];
 const body='OWNER RESPONSE v1\n'+JSON.stringify(Object.fromEntries(keys.map(k=>[k,payload[k]])));
 const published={id:55,body,user:{id:13,type:'Bot'},issue_url:issueUrl};
 const rows=[source,published];
 const fetchImpl=async(url,options={})=>{
   const path=new URL(url).pathname;
   if(path==='/app')return response(200,{id:11,slug:'neutral-bridge'});
   if(path==='/app/installations/12')return response(200,{id:12,app_id:11,
     permissions:{issues:'write',metadata:'read'}});
   if(path==='/user/13'){
     assert.equal(options.headers.authorization,'Bearer short-lived');
     return response(200,{id:13,type:'Bot',login:'neutral-bridge[bot]'});
   }
   if(path==='/app/installations/12/access_tokens')return response(201,{
     token:'short-lived',expires_at:new Date(Date.now()+3600000).toISOString(),
     permissions:{issues:'write',metadata:'read'},repositories:[{id:14}]});
   if(path==='/installation/repositories'){
     assert.equal(options.headers.authorization,'Bearer short-lived');
     return response(200,{total_count:1,repositories:[{id:14}]});
   }
   if(path==='/repos/neutral/solo')return response(200,{id:14,full_name:'neutral/solo',
     private:true,permissions:{push:false,admin:false}});
   if(path.endsWith('/issues/9/comments'))return response(200,rows);
   throw new Error('unexpected path');
 };
 const adapter=new GitHubAppIssueAdapter({appId:11,appBotUserId:13,installationId:12,
   repositoryOwner:'neutral',repositoryName:'solo',repositoryId:14,issueNumber:9,
   ownerLogin:'owner-login',privateKey:privateKey.export({type:'pkcs8',format:'pem'}),fetchImpl});
 const receipt={type:'RECEIPT',questionId:7,...payload};
 assert.equal(await adapter.verifyPublishedReceipt(receipt,55),true);
 source.body=sourceBody+' modified';
 await assert.rejects(()=>adapter.verifyPublishedReceipt(receipt,55),
   e=>e.code==='RECEIPT_SOURCE_VERSION_UNVERIFIED');
 source.body=sourceBody;
 published.body=body+' changed';
 await assert.rejects(()=>adapter.verifyPublishedReceipt(receipt,55),
   e=>e.code==='RECEIPT_PUBLICATION_UNVERIFIED');
 published.body=body;
 rows.push({...published,id:56});
 await assert.rejects(()=>adapter.verifyPublishedReceipt(receipt,55),
   e=>e.code==='RECEIPT_PUBLICATION_UNVERIFIED');
});
test('state PAT owner-role permissions do not replace identity and ruleset checks',async()=>{
 const owner='state-owner',repository='state-repo',branch='owner-response-state';
 const rules=[{type:'non_fast_forward'},{type:'deletion'},{type:'required_linear_history'}];
 const ruleset={id:21,source_type:'Repository',source:owner+'/'+repository,target:'branch',
   enforcement:'active',conditions:{ref_name:{include:['refs/heads/'+branch],exclude:[]}},
   rules,updated_at:'2026-12-18T10:00:00Z',bypass_actors:[]};
 const canonical=value=>value===null||typeof value!=='object'?JSON.stringify(value):
   Array.isArray(value)?'['+value.map(canonical).join(',')+']':
   '{'+Object.keys(value).sort().map(k=>JSON.stringify(k)+':'+canonical(value[k])).join(',')+'}';
 const fingerprint=createHash('sha256').update(canonical(Object.fromEntries(
   ['id','source_type','source','target','enforcement','conditions','rules','updated_at'].map(k=>[k,ruleset[k]])))).digest('hex');
 const ownerRole={admin:true,maintain:true,push:true,triage:true,pull:true};
 let privateVisible=false,bridgeId=31,stateId=30,bridgePublic=true,statePublic=true;
 const calls=[];
 const fetchImpl=async (url,options={})=>{
   const path=new URL(url).pathname;
   calls.push({path,method:options.method||'GET'});
   assert.equal(options.method||'GET','GET','identity verification must never write');
   if(path==='/repos/state-owner/state-repo')
     return response(200,{id:stateId,full_name:'state-owner/state-repo',private:!statePublic,permissions:ownerRole});
   if(path==='/repos/bridge-owner/bridge-repo')
     return response(200,{id:bridgeId,full_name:'bridge-owner/bridge-repo',private:!bridgePublic,permissions:ownerRole});
   if(path==='/repos/private-owner/private-repo')
     return response(privateVisible?200:404,privateVisible?{id:99,full_name:'private-owner/private-repo'}:{});
   if(path.endsWith('/rules/branches/owner-response-state'))
     return response(200,rules.map(r=>({...r,ruleset_id:21,ruleset_source_type:'Repository',ruleset_source:'state-owner/state-repo'})));
   if(path.endsWith('/rulesets/21'))return response(200,ruleset);
   if(path.endsWith('/git/ref/heads/owner-response-state'))
     return response(200,{ref:'refs/heads/owner-response-state',object:{type:'commit',sha:'a'.repeat(40)}});
   throw new Error('unexpected state endpoint '+path);
 };
 const adapter=new GitHubStateAdapter({token:'state-token',owner,repository,repositoryId:30,branch,
   rulesetFingerprint:fingerprint,bridgeRepository:{owner:'bridge-owner',repository:'bridge-repo',id:31},
   privateRepository:{owner:'private-owner',repository:'private-repo',id:32},fetchImpl});
 // GitHub returns the account owner's role for both public repositories, not PAT's scopes.
 assert.equal((await adapter.readRef()).object.sha,'a'.repeat(40));
 assert.deepEqual([...new Set(calls.map(x=>x.method))],['GET']);
 privateVisible=true;
 await assert.rejects(()=>adapter.readRef(),e=>e.code==='STATE_TOKEN_HAS_PRIVATE_REPOSITORY_ACCESS');
 privateVisible=false;
 bridgeId=999;
 await assert.rejects(()=>adapter.readRef(),e=>e.code==='STATE_BRIDGE_REPOSITORY_UNVERIFIED');
 bridgeId=31;
 bridgePublic=false;
 await assert.rejects(()=>adapter.readRef(),e=>e.code==='STATE_BRIDGE_REPOSITORY_UNVERIFIED');
 bridgePublic=true;
 stateId=999;
 await assert.rejects(()=>adapter.readRef(),e=>e.code==='STATE_REPOSITORY_IDENTITY_INVALID');
 stateId=30;
 statePublic=false;
 await assert.rejects(()=>adapter.readRef(),e=>e.code==='STATE_REPOSITORY_IDENTITY_INVALID');
 statePublic=true;
 ruleset.bypass_actors=[{actor_id:77}];
 await assert.rejects(()=>adapter.readRef(),e=>e.code==='STATE_RULESET_FINGERPRINT_MISMATCH');
 ruleset.bypass_actors=[];
 ruleset.enforcement='evaluate';
 await assert.rejects(()=>adapter.readRef(),e=>e.code==='STATE_RULESET_FINGERPRINT_MISMATCH');
 ruleset.enforcement='active';
 assert.equal((await adapter.readRef()).object.sha,'a'.repeat(40));
});
test('GitHub run verifier checks the pinned active main ruleset',async()=>{
 const ruleset={id:11,source_type:'Repository',source:'bridge-owner/bridge',target:'branch',enforcement:'active',
   conditions:{ref_name:{include:['refs/heads/main'],exclude:[]}},
   rules:[{type:'pull_request'},{type:'non_fast_forward'},{type:'deletion'}],
   updated_at:'2026-12-18T10:00:00Z',bypass_actors:[]};
 const keys=['id','source_type','source','target','enforcement','conditions','rules','updated_at'];
 const canonical=v=>v===null||typeof v!=='object'?JSON.stringify(v):Array.isArray(v)?'['+v.map(canonical).join(',')+']':
   '{'+Object.keys(v).sort().map(k=>JSON.stringify(k)+':'+canonical(v[k])).join(',')+'}';
 const body={};for(const k of keys)body[k]=ruleset[k];
 const pin=createHash('sha256').update(canonical(body)).digest('hex');
 const effective=ruleset.rules.map(r=>({...r,ruleset_id:11,ruleset_source_type:'Repository',ruleset_source:'bridge-owner/bridge'}));
 const fetchImpl=async url=>{
   const path=new URL(url).pathname;
   if(path.endsWith('/rules/branches/main'))return response(200,effective);
   if(path.endsWith('/rulesets/11'))return response(200,ruleset);
   throw new Error('unexpected protection endpoint '+path);
 };
 const verifier=new GitHubRunVerifier({token:'read-token',owner:'bridge-owner',repository:'bridge',
   repositoryId:9,workflowId:8,workflowPath:'.github/workflows/worker.yml',mainRulesetFingerprint:pin,fetchImpl});
 assert.equal(await verifier.verifyProtection(),true);
 ruleset.bypass_actors=[{actor_id:9}];
 await assert.rejects(()=>verifier.verifyProtection(),e=>e.code==='BRIDGE_PROTECTION_UNVERIFIED');
});

test('completed-main verifier rejects in-progress or untrusted run evidence',async()=>{
 const run={runId:7,attempt:1,workflowId:8,sha:'a'.repeat(40)};
 let status='completed';
 const fetchImpl=async url=>{
   const path=new URL(url).pathname;
   if(path.endsWith('/actions/runs/7/attempts/1'))return response(200,{id:7,run_attempt:1,workflow_id:8,
     status,conclusion:'success',head_branch:'main',head_sha:run.sha,path:'.github/workflows/worker.yml',
     event:'schedule',repository:{id:9,full_name:'bridge-owner/bridge'},head_repository:{id:9,full_name:'bridge-owner/bridge'}});
   if(path.endsWith('/branches/main'))return response(200,{commit:{sha:run.sha}});
   throw new Error('unexpected run endpoint '+path);
 };
 const verifier=new GitHubRunVerifier({token:'read-token',owner:'bridge-owner',repository:'bridge',
   repositoryId:9,workflowId:8,workflowPath:'.github/workflows/worker.yml',mainRulesetFingerprint:'a'.repeat(64),fetchImpl});
 assert.equal(await verifier.verify(run),true);
 status='in_progress';
 await assert.rejects(()=>verifier.verify(run),e=>e.code==='RUN_PROOF_NOT_SUCCESSFUL');
});
