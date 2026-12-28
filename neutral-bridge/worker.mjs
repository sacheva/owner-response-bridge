import {Stop,selectReviewableReceipt} from './src/protocol.mjs';
import {OwnerBridge} from './src/engine.mjs';
import {TelegramAdapter} from './src/adapters/telegram.mjs';
import {GitHubAppIssueAdapter} from './src/adapters/github-app.mjs';
import {GitHubStateAdapter} from './src/adapters/github-state.mjs';
import {GitHubRunVerifier} from './src/adapters/github-run.mjs';
import {EncryptedGitHubJournal} from './src/journal.mjs';

const env=process.env;
const required=(name)=>{const value=env[name];if(typeof value!=='string'||!value.trim())throw new Stop('CONFIG_MISSING_'+name);return value;};
const number=name=>{const value=required(name);if(!/^[1-9][0-9]{0,18}$/.test(value))throw new Stop('CONFIG_INVALID_'+name);return Number(value);};
const repo=required('GITHUB_REPOSITORY');
if(env.GITHUB_REF!=='refs/heads/main'||env.GITHUB_EVENT_NAME==='pull_request'||
  env.GITHUB_WORKFLOW_REF!==repo+'/.github/workflows/neutral-bridge-worker.yml@refs/heads/main')
  throw new Stop('UNTRUSTED_WORKFLOW_CONTEXT');
const mode=required('BRIDGE_MODE'),operation=required('BRIDGE_OPERATION');
if(required('STATE_TOKEN_SCOPE_VERIFIED')!=='true') throw new Stop('STATE_TOKEN_SCOPE_UNVERIFIED');
if(!['commissioning','activation','active'].includes(mode)||!['enroll','test','activate','poll','verify'].includes(operation))
  throw new Stop('MODE_OR_OPERATION_INVALID');
if(((operation==='enroll'||operation==='test')&&mode!=='commissioning')||
  (operation==='activate'&&mode!=='activation')||((operation==='poll'||operation==='verify')&&mode!=='active'))
  throw new Stop('MODE_OPERATION_MISMATCH');

const identity={botId:number('TELEGRAM_BOT_ID'),ownerId:number('TELEGRAM_OWNER_USER_ID'),
  privateChatId:number('TELEGRAM_PRIVATE_CHAT_ID'),epoch:number('TELEGRAM_OWNER_EPOCH')};
const masterHex=required('JOURNAL_MASTER_KEY');
if(!/^[0-9a-f]{64}$/.test(masterHex)) throw new Stop('JOURNAL_KEY_INVALID');
const state=new GitHubStateAdapter({token:required('STATE_REPOSITORY_TOKEN'),
  owner:required('STATE_REPOSITORY_OWNER'),repository:required('STATE_REPOSITORY_NAME'),
  repositoryId:number('STATE_REPOSITORY_ID'),branch:required('STATE_BRANCH'),
  rulesetFingerprint:required('STATE_RULESET_FINGERPRINT'),
  bridgeRepository:{owner:required('BRIDGE_REPOSITORY_OWNER'),repository:required('BRIDGE_REPOSITORY_NAME'),
    id:number('BRIDGE_REPOSITORY_ID')},
  privateRepository:{owner:required('PRIVATE_REPOSITORY_OWNER'),repository:required('PRIVATE_REPOSITORY_NAME'),
    id:number('PRIVATE_REPOSITORY_ID')}});
const journal=new EncryptedGitHubJournal({state,genesis:required('STATE_GENESIS_SHA'),master:Buffer.from(masterHex,'hex')});
const telegram=new TelegramAdapter({token:required('TELEGRAM_BOT_TOKEN'),identity});
const issue=new GitHubAppIssueAdapter({appId:number('GITHUB_APP_ID'),appBotUserId:number('GITHUB_APP_BOT_USER_ID'),
  installationId:number('GITHUB_APP_INSTALLATION_ID'),repositoryOwner:required('PRIVATE_REPOSITORY_OWNER'),
  repositoryName:required('PRIVATE_REPOSITORY_NAME'),repositoryId:number('PRIVATE_REPOSITORY_ID'),
  issueNumber:number('PRIVATE_ISSUE_NUMBER'),ownerLogin:required('OWNER_LOGIN'),
  privateKey:required('GITHUB_APP_PRIVATE_KEY')});
const runVerifier=new GitHubRunVerifier({token:required('GITHUB_TOKEN'),owner:required('BRIDGE_REPOSITORY_OWNER'),
  repository:required('BRIDGE_REPOSITORY_NAME'),repositoryId:number('BRIDGE_REPOSITORY_ID'),
  workflowId:number('BRIDGE_WORKFLOW_ID'),workflowPath:'.github/workflows/neutral-bridge-worker.yml',
  mainRulesetFingerprint:required('BRIDGE_MAIN_RULESET_FINGERPRINT')});
const run={runId:number('GITHUB_RUN_ID'),attempt:number('GITHUB_RUN_ATTEMPT'),
  workflowId:number('BRIDGE_WORKFLOW_ID'),sha:required('GITHUB_SHA')};
const bridge=new OwnerBridge({identity,telegram,issue,journal,runVerifier,clock:()=>Math.floor(Date.now()/1000),
  config:{mode:mode==='commissioning'?'COMMISSIONING':'ACTIVE',
    exclusiveConsumer:required('BRIDGE_EXCLUSIVE_CONSUMER_VERIFIED')==='true',
    protectionVerified:required('BRIDGE_PROTECTION_VERIFIED')==='true',run}});
await telegram.preflight();

let result;
if(operation==='enroll') result=await bridge.enroll();
else if(operation==='activate') result=await bridge.activate();
else if(operation==='verify') {
  // Read-only independent projection: no comment, Telegram send, cursor or journal writes.
  const snapshot=await bridge.state();
  const current=await issue.getOpenQuestions();
  const id=selectReviewableReceipt(snapshot,current,Math.floor(Date.now()/1000));
  await bridge.verifyReceipt(id);
  result='VERIFIED 1';
}
else if(operation==='test') {
  const current=await bridge.state();
  result=current.testIntent?await bridge.consumeTestReply():await bridge.beginTest();
} else {
  const current=await bridge.state();
  if([...current.receipts.values()].some(r=>!current.finalized.has(r.updateId))) {
    result=await bridge.consumeDecision(null);
  } else {
    const questions=await issue.getOpenQuestions();
    if(!questions.length) {
      const ids=new Set([...current.intents.keys(),...current.questions.keys()]);
      const receipted=new Set([...current.receipts.values()].map(r=>r.questionId));
      const stale=[...ids].filter(id=>!current.invalidated.has(id)&&!receipted.has(id));
      for(const id of stale) await bridge.invalidate(id,'SOURCE_MISSING_OR_CLOSED');
      const pending=await bridge.observeIdleInbox();
      result=pending.length?'INBOX_PENDING':stale.length?'SOURCE_INVALIDATED':'IDLE';
    } else {
      const q=questions[0],binding=current.questions.get(q.id),intent=current.intents.get(q.id);
      const receiptExists=[...current.receipts.values()].some(r=>r.questionId===q.id);
      if(current.invalidated.has(q.id)) result='QUESTION_INVALIDATED';
      else if(receiptExists) {
        // Keep the bound question under observation for owner revoke/conflict.
        // Never send a second acknowledgement or publish a second decision.
        result=await bridge.consumeDecision(q);
      } else if(binding&&(binding.version!==q.version||binding.digest!==q.digest)) {
        await bridge.invalidate(q.id,'SOURCE_VERSION_CHANGED');
        result='SOURCE_INVALIDATED';
      } else if(intent&&!binding) {
        await bridge.invalidate(q.id,'SEND_STATE_AMBIGUOUS');
        result='SEND_AMBIGUOUS_INVALIDATED';
      } else {
        if(!binding) await bridge.sendQuestion(q);
        const fresh=await issue.getOpenQuestions();
        if(fresh.length!==1||fresh[0].id!==q.id||fresh[0].version!==q.version||fresh[0].digest!==q.digest) {
          await bridge.invalidate(q.id,'SOURCE_CHANGED_OR_CLOSED');
          result='SOURCE_INVALIDATED';
        } else result=await bridge.consumeDecision(fresh[0]);
      }
    }
  }
}
process.stdout.write(String(result)+'\n');
