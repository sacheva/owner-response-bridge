import test from 'node:test';
import assert from 'node:assert/strict';
import {OwnerBridge} from '../src/engine.mjs';
import {selectReviewableReceipt,validateQuestion,reduce} from '../src/protocol.mjs';

class MemoryJournal {
  constructor(){this.events=[];}
  async read(){return {events:structuredClone(this.events)};}
  async append(_snapshot,event){this.events.push(structuredClone(event));return this.read();}
}
class FakeTelegram {
  constructor(){this.updates=[];this.sent=[];this.webhook='';this.failText=null;}
  async getMe(){return {id:30,is_bot:true};}
  async getChat(id){return {id,type:'private'};}
  async getWebhookInfo(){return {url:this.webhook};}
  async sendMessage(chat_id,text){
    if(text===this.failText) throw new Error('ambiguous send');
    const row={message_id:this.sent.length+1,date:100+this.sent.length,chat:{id:chat_id,type:'private'},from:{id:30,is_bot:true},text};
    this.sent.push(row);return row;
  }
  async getUpdates(offset){return this.updates.filter(x=>x.update_id>=offset);}
}
const identity={botId:30,ownerId:40,privateChatId:50,epoch:1};
const run={runId:101,attempt:1,workflowId:202,sha:'b'.repeat(40)};
const question={id:7,version:1,digest:'a'.repeat(64),prompt:'Choose one option\nA: First\nB: Second',options:['A','B'],expiresAt:1000};
function setup(mode='COMMISSIONING') {
  const telegram=new FakeTelegram(),journal=new MemoryJournal(),receipts=[];
  const issue={currentQuestions:[question],async getOpenQuestions(){return this.currentQuestions;},
    async verifyIdentity(){return {verified:true};},
    async verifyPublishedReceipt(receipt,commentId){
      return receipts.some(row=>row.id===commentId&&
        row.value.correlation===receipt.correlation&&
        row.value.decisionId===receipt.questionId&&
        row.value.version===receipt.version&&
        row.value.digest===receipt.digest);
    },
    async appendReceipt(value){
      const existing=receipts.find(x=>x.value.correlation===value.correlation);
      if(existing)return existing.id;
      const row={id:55+receipts.length,value};receipts.push(row);return row.id;
    }};
  const completedRunIds=new Set([run.runId]);
  const runVerifier={async verify(value){return completedRunIds.has(value.runId)&&value.sha===run.sha;},async verifyProtection(){return true;}};
  const config={mode,exclusiveConsumer:true,protectionVerified:true,run};
  const make=(mode,proof=run)=>new OwnerBridge({identity,telegram,issue,journal,runVerifier,clock:()=>110,
    config:{...config,mode,run:proof}});
  return {bridge:make(mode),make,telegram,journal,issue,receipts,completedRunIds};
}
async function commission(s) {
  await s.bridge.enroll();await s.bridge.beginTest();
  s.telegram.updates=[{update_id:0,message:{message_id:90,date:105,text:'ТЕСТ',
    from:{id:40,is_bot:false},chat:{id:50,type:'private'},reply_to_message:{message_id:1}}}];
  assert.equal(await s.bridge.consumeTestReply(),'TEST_PASSED');
  const active=s.make('ACTIVE');assert.equal(await active.activate(),'ACTIVE');return active;
}
test('enrollment binds bot, owner, chat and epoch and rejects changed identity before any send',async()=>{
  const s=setup();
  await s.bridge.enroll();
  const saved=await s.bridge.state();
  assert.deepEqual(saved.enrollmentIdentity,identity);
  for(const key of ['botId','ownerId','privateChatId','epoch']) {
    const altered={...identity,[key]:identity[key]+1};
    const mismatch=new OwnerBridge({identity:altered,telegram:s.telegram,issue:s.issue,
      journal:s.journal,runVerifier:{async verifyProtection(){return true;}},clock:()=>110,
      config:{mode:'COMMISSIONING',exclusiveConsumer:true,protectionVerified:true,run}});
    await assert.rejects(()=>mismatch.beginTest(),e=>e.code==='ENROLLMENT_IDENTITY_MISMATCH');
  }
  assert.equal(s.telegram.sent.length,0);
  assert.equal((await s.bridge.state()).testComplete,false);
});
test('enrollment and one exact TEST exchange',async()=>{
  const s=setup();assert.equal(await s.bridge.enroll(),'ENROLLED');
  assert.equal(await s.bridge.beginTest(),'TEST_WAITING_REPLY');
  s.telegram.updates=[{update_id:0,message:{message_id:90,date:105,text:'ТЕСТ',
    from:{id:40,is_bot:false},chat:{id:50,type:'private'},reply_to_message:{message_id:1}}}];
  assert.equal(await s.bridge.consumeTestReply(),'TEST_PASSED');
  assert.equal((await s.bridge.state()).testComplete,true);
  assert.equal((await s.bridge.state()).cursor,1);assert.equal(s.telegram.sent.length,2);
});
test('durably skip only exact owner /start before bound TEST without resetting inbox',async()=>{
 const s=setup();await s.bridge.enroll();await s.bridge.beginTest();
 s.telegram.updates=[
   {update_id:0,message:{message_id:89,date:103,text:'/start',from:{id:40,is_bot:false},chat:{id:50,type:'private'}}},
   {update_id:1,message:{message_id:90,date:105,text:'ТЕСТ',from:{id:40,is_bot:false},
     chat:{id:50,type:'private'},reply_to_message:{message_id:1}}}
 ];
 assert.equal(await s.bridge.consumeTestReply(),'TEST_PASSED');
 const state=await s.bridge.state();
 assert.equal(state.ignoredStart.has(0),true);
 assert.equal(state.cursor,2);assert.equal(state.testComplete,true);
 assert.equal(s.telegram.sent.length,2);
});
test('untrusted start does not advance the TEST cursor',async()=>{
 const s=setup();await s.bridge.enroll();await s.bridge.beginTest();
 s.telegram.updates=[{update_id:0,message:{message_id:89,date:103,text:'/start',
   from:{id:41,is_bot:false},chat:{id:50,type:'private'}}}];
 await assert.rejects(()=>s.bridge.consumeTestReply(),e=>e.code==='SENDER_OR_CHAT_MISMATCH');
 assert.equal((await s.bridge.state()).cursor,0);
 assert.equal((await s.bridge.state()).ignoredStart.size,0);
});
test('ambiguous TEST ACK cannot complete TEST or authorize activation',async()=>{
 const s=setup();await s.bridge.enroll();await s.bridge.beginTest();
 s.telegram.updates=[{update_id:0,message:{message_id:90,date:105,text:'ТЕСТ',
   from:{id:40,is_bot:false},chat:{id:50,type:'private'},reply_to_message:{message_id:1}}}];
 s.telegram.failText='ТЕСТ · Ответ получен и сохранён. Реальное решение не принималось.';
 await assert.rejects(()=>s.bridge.consumeTestReply());
 let state=await s.bridge.state();
 assert.equal(state.testReplySeen.updateId,0);assert.equal(state.testAckIntent,true);
 assert.equal(state.testAcked,false);assert.equal(state.testComplete,false);
 await assert.rejects(()=>s.bridge.consumeTestReply(),e=>e.code==='TEST_ACK_AMBIGUOUS_MANUAL_REVIEW');
 await assert.rejects(()=>s.make('ACTIVE').activate(),e=>e.code==='TEST_REQUIRED');
 assert.equal(s.telegram.sent.length,1);
});
test('successful TEST needs independently confirmed completed run before activation',async()=>{
 const s=setup();await s.bridge.enroll();await s.bridge.beginTest();
 s.telegram.updates=[{update_id:0,message:{message_id:90,date:105,text:'ТЕСТ',
   from:{id:40,is_bot:false},chat:{id:50,type:'private'},reply_to_message:{message_id:1}}}];
 assert.equal(await s.bridge.consumeTestReply(),'TEST_PASSED');
 const rejecting=new OwnerBridge({identity,telegram:s.telegram,issue:s.issue,journal:s.journal,
   runVerifier:{async verifyProtection(){return true;},async verify(){return false;}},clock:()=>110,
   config:{mode:'ACTIVE',exclusiveConsumer:true,protectionVerified:true,run}});
 await assert.rejects(()=>rejecting.activate(),e=>e.code==='TEST_SUCCESSFUL_RUN_NOT_VERIFIED');
 assert.equal((await s.bridge.state()).mode,'OFF');
 assert.equal(await s.make('ACTIVE').activate(),'ACTIVE');
});
test('reject webhook before polling',async()=>{
  const s=setup();s.telegram.webhook='synthetic-webhook-present';
  await assert.rejects(()=>s.bridge.preflight(),e=>e.code==='PREFLIGHT_FAILED');
  assert.equal(s.telegram.updates.length,0);
});
test('TEST requires exact owner reply binding',async()=>{
  const s=setup();await s.bridge.enroll();await s.bridge.beginTest();
  s.telegram.updates=[{update_id:0,message:{message_id:90,date:105,text:'ТЕСТ',
    from:{id:41,is_bot:false},chat:{id:50,type:'private'},reply_to_message:{message_id:1}}}];
  await assert.rejects(()=>s.bridge.consumeTestReply(),e=>e.code==='SENDER_OR_CHAT_MISMATCH');
  assert.equal((await s.bridge.state()).testComplete,false);
});
test('ambiguous TEST send is never retried',async()=>{
  const s=setup();await s.bridge.enroll();
  s.telegram.failText='ТЕСТ · Проверка связи. Ответьте словом ТЕСТ. Решение не запрашивается.';
  await assert.rejects(()=>s.bridge.beginTest());assert.equal((await s.bridge.state()).testIntent,true);
  await assert.rejects(()=>s.bridge.beginTest(),e=>e.code==='TEST_SEND_AMBIGUOUS');
});
test('question send intent prevents duplicate after ambiguous send',async()=>{
  const s=setup(),active=await commission(s);
  const q={id:7,version:1,digest:'a'.repeat(64),prompt:'Choose one option\nA: First\nB: Second',options:['A','B'],expiresAt:1000};
  s.telegram.failText=q.prompt;await assert.rejects(()=>active.sendQuestion(q));
  await assert.rejects(()=>active.sendQuestion(q),e=>e.code==='QUESTION_SEND_AMBIGUOUS');
});
test('decision is journaled, published once, acknowledged and cursor advanced',async()=>{
  const s=setup(),active=await commission(s);
  const q={id:7,version:1,digest:'a'.repeat(64),prompt:'Choose one option\nA: First\nB: Second',options:['A','B'],expiresAt:1000};
  assert.equal(await active.sendQuestion(q),'QUESTION_SENT');
  s.telegram.updates.push({update_id:1,message:{message_id:91,date:105,text:'CHOICE A',
    from:{id:40,is_bot:false},chat:{id:50,type:'private'},reply_to_message:{message_id:3}}});
  assert.equal(await active.consumeDecision(q),'RECEIPT_STORED');
  const state=await active.state();assert.equal(state.cursor,2);assert.equal(state.acked.has(1),true);
  assert.equal(s.receipts.length,1);assert.equal(s.receipts[0].value.option,'A');
  assert.equal(await active.verifyReceipt(1),'REVIEWABLE');
});
test('issue receipt publication recovers idempotently after ambiguous response',async()=>{
  const s=setup(),active=await commission(s);
  const q={id:7,version:1,digest:'a'.repeat(64),prompt:'Choose one option\nA: First\nB: Second',options:['A','B'],expiresAt:1000};
  await active.sendQuestion(q);
  s.telegram.updates.push({update_id:1,message:{message_id:91,date:105,text:'CHOICE B',
    from:{id:40,is_bot:false},chat:{id:50,type:'private'},reply_to_message:{message_id:3}}});
  const append=s.issue.appendReceipt.bind(s.issue);let first=true;
  s.issue.appendReceipt=async value=>{const id=await append(value);if(first){first=false;throw new Error('lost response');}return id;};
  await assert.rejects(()=>active.consumeDecision(q));assert.equal((await active.state()).receipts.size,1);
  assert.equal(await active.consumeDecision(q),'RECEIPT_STORED');assert.equal(s.receipts.length,1);
});
test('receipt recovery records successful distinct finalizing run without rewriting origin',async()=>{
  const s=setup(),active=await commission(s);
  const q={...question};await active.sendQuestion(q);
  s.telegram.updates.push({update_id:1,message:{message_id:91,date:105,text:'CHOICE A',
    from:{id:40,is_bot:false},chat:{id:50,type:'private'},reply_to_message:{message_id:3}}});
  const original=s.issue.appendReceipt.bind(s.issue);let first=true;
  s.issue.appendReceipt=async value=>{const id=await original(value);if(first){first=false;throw new Error('lost response');}return id;};
  await assert.rejects(()=>active.consumeDecision(q));
  const pending=await active.state();assert.equal(pending.receipts.size,1);
  assert.equal(pending.finalized.size,0);
  s.completedRunIds.delete(run.runId);
  const recoveryRun={...run,runId:102};s.completedRunIds.add(102);
  const resumed=s.make('ACTIVE',recoveryRun);
  assert.equal(await resumed.consumeDecision(q),'RECEIPT_STORED');
  const finished=await resumed.state();
  assert.equal(finished.receipts.get(1).run.runId,run.runId);
  assert.equal(finished.finalized.get(1).runId,102);
  assert.equal(await resumed.verifyReceipt(1),'REVIEWABLE');
  assert.equal(s.receipts.length,1);
});
test('receipt finalization recovers after cursor advance without a second comment or ACK',async()=>{
  const s=setup(),active=await commission(s);
  await active.sendQuestion({...question});
  s.telegram.updates.push({update_id:1,message:{message_id:91,date:105,text:'CHOICE A',
    from:{id:40,is_bot:false},chat:{id:50,type:'private'},reply_to_message:{message_id:3}}});
  const append=s.journal.append.bind(s.journal);
  let interrupted=false;
  s.journal.append=async (snapshot,event)=>{
    if(event.type==='RECEIPT_FINALIZED'&&!interrupted){
      interrupted=true;throw new Error('simulated crash after durable cursor');
    }
    return append(snapshot,event);
  };
  await assert.rejects(()=>active.consumeDecision({...question}),/simulated crash/);
  const partial=await active.state();
  assert.equal(partial.cursor,2);
  assert.equal(partial.acked.has(1),true);
  assert.equal(partial.finalized.has(1),false);
  assert.equal(s.receipts.length,1);
  const sentBefore=s.telegram.sent.length;
  const recoveryRun={...run,runId:102};s.completedRunIds.add(102);
  const resumed=s.make('ACTIVE',recoveryRun);
  assert.equal(await resumed.consumeDecision(null),'RECEIPT_STORED');
  assert.equal((await resumed.state()).finalized.get(1).runId,102);
  assert.equal((await resumed.state()).receipts.get(1).run.runId,101);
  assert.equal((await resumed.state()).cursor,2);
  assert.equal(s.receipts.length,1);
  assert.equal(s.telegram.sent.length,sentBefore);
  assert.equal(await resumed.verifyReceipt(1),'REVIEWABLE');
});
test('durable TEST reply seen recovers after crash before ACK intent, never repeats control TEST',async()=>{
  const s=setup();
  await s.bridge.enroll();await s.bridge.beginTest();
  s.telegram.updates=[{update_id:0,message:{message_id:90,date:105,text:'ТЕСТ',
    from:{id:40,is_bot:false},chat:{id:50,type:'private'},reply_to_message:{message_id:1}}}];
  const append=s.journal.append.bind(s.journal);
  let interrupted=false;
  s.journal.append=async (snapshot,event)=>{
    if(event.type==='TEST_ACK_INTENT'&&!interrupted){
      interrupted=true;throw new Error('simulated crash after TEST_REPLY_SEEN');
    }
    return append(snapshot,event);
  };
  await assert.rejects(()=>s.bridge.consumeTestReply(),/simulated crash/);
  const partial=await s.bridge.state();
  assert.equal(partial.testReplySeen.updateId,0);
  assert.equal(partial.testAckIntent,false);
  assert.equal(partial.testComplete,false);
  s.telegram.updates=[];
  assert.equal(await s.bridge.consumeTestReply(),'TEST_PASSED');
  const complete=await s.bridge.state();
  assert.equal(complete.testComplete,true);
  assert.equal(complete.cursor,1);
  assert.equal(s.telegram.sent.length,2);
  await assert.rejects(()=>s.bridge.consumeTestReply(),e=>e.code==='TEST_NOT_WAITING');
});
test('ambiguous acknowledgement is never sent twice',async()=>{
  const s=setup(),active=await commission(s);
  const q={id:7,version:1,digest:'a'.repeat(64),prompt:'Choose one option\nA: First\nB: Second',options:['A','B'],expiresAt:1000};
  await active.sendQuestion(q);
  s.telegram.updates.push({update_id:1,message:{message_id:91,date:105,text:'CHOICE A',
    from:{id:40,is_bot:false},chat:{id:50,type:'private'},reply_to_message:{message_id:3}}});
  s.telegram.failText='Решение записано. Для принятия требуется независимая сверка.';
  await assert.rejects(()=>active.consumeDecision(q));
  await assert.rejects(()=>active.consumeDecision(q),e=>e.code==='ACK_AMBIGUOUS_MANUAL_REVIEW');
  assert.equal((await active.state()).ackIntents.has(1),true);
  assert.equal((await active.state()).acked.has(1),false);
});

test('deleted or closed source invalidates before a Telegram decision is receipted',async()=>{
  const s=setup(),active=await commission(s);
  const q={id:7,version:1,digest:'a'.repeat(64),prompt:'Choose one option\nA: First\nB: Second',options:['A','B'],expiresAt:1000};
  await active.sendQuestion(q);
  s.issue.currentQuestions=[];
  s.telegram.updates.push({update_id:1,message:{message_id:91,date:105,text:'CHOICE A',
    from:{id:40,is_bot:false},chat:{id:50,type:'private'},reply_to_message:{message_id:3}}});
  await assert.rejects(()=>active.consumeDecision(q),e=>e.code==='QUESTION_SOURCE_CHANGED');
  const state=await active.state();assert.equal(state.invalidated.has(q.id),true);
  assert.equal(state.receipts.size,0);assert.equal(s.telegram.sent.length,3);
});
test('edited source version invalidates old binding and stale reply',async()=>{
  const s=setup(),active=await commission(s);
  const q={id:7,version:1,digest:'a'.repeat(64),prompt:'Choose one option\nA: First\nB: Second',options:['A','B'],expiresAt:1000};
  await active.sendQuestion(q);
  s.issue.currentQuestions=[{...q,version:2,digest:'c'.repeat(64)}];
  s.telegram.updates.push({update_id:1,message:{message_id:91,date:105,text:'CHOICE A',
    from:{id:40,is_bot:false},chat:{id:50,type:'private'},reply_to_message:{message_id:3}}});
  await assert.rejects(()=>active.consumeDecision(q),e=>e.code==='QUESTION_SOURCE_CHANGED');
  assert.equal((await active.state()).invalidated.has(q.id),true);
  assert.equal((await active.state()).receipts.size,0);
});
test('a question can produce only one durable receipt',async()=>{
  const s=setup(),active=await commission(s);
  const q={id:7,version:1,digest:'a'.repeat(64),prompt:'Choose one option\nA: First\nB: Second',options:['A','B'],expiresAt:1000};
  await active.sendQuestion(q);
  s.telegram.updates.push({update_id:1,message:{message_id:91,date:105,text:'CHOICE A',
    from:{id:40,is_bot:false},chat:{id:50,type:'private'},reply_to_message:{message_id:3}}});
  assert.equal(await active.consumeDecision(q),'RECEIPT_STORED');
  s.telegram.updates.push({update_id:2,message:{message_id:92,date:106,text:'CHOICE B',
    from:{id:40,is_bot:false},chat:{id:50,type:'private'},reply_to_message:{message_id:3}}});
  const sentBefore=s.telegram.sent.length;
  assert.equal(await active.consumeDecision(q),'OWNER_CONFLICT_MANUAL_REVIEW');
  const state=await active.state();
  assert.equal(state.receipts.size,1);assert.equal(state.followups.get(q.id).kind,'CONFLICT');
  assert.equal(state.cursor,3);assert.equal(s.receipts.length,1);
  assert.equal(s.telegram.sent.length,sentBefore);
  await assert.rejects(()=>active.verifyReceipt(1),e=>e.code==='RECEIPT_NOT_COMPLETE');
});
test('choice then owner revoke is durable and blocks the prior receipt without second ACK',async()=>{
  const s=setup(),active=await commission(s),q={...question};
  await active.sendQuestion(q);
  s.telegram.updates.push({update_id:1,message:{message_id:91,date:105,text:'CHOICE A',
    from:{id:40,is_bot:false},chat:{id:50,type:'private'},reply_to_message:{message_id:3}}});
  assert.equal(await active.consumeDecision(q),'RECEIPT_STORED');
  s.telegram.updates.push({update_id:2,message:{message_id:92,date:106,text:'ОТОЗВАТЬ',
    from:{id:40,is_bot:false},chat:{id:50,type:'private'},reply_to_message:{message_id:3}}});
  const sentBefore=s.telegram.sent.length;
  assert.equal(await active.consumeDecision(q),'OWNER_REVOKED');
  const state=await active.state();
  assert.equal(state.followups.get(q.id).kind,'REVOKE');
  assert.equal(state.cursor,3);assert.equal(state.receipts.size,1);
  assert.equal(s.receipts.length,1);assert.equal(s.telegram.sent.length,sentBefore);
  await assert.rejects(()=>active.verifyReceipt(1),e=>e.code==='RECEIPT_NOT_COMPLETE');
});
test('fresh verifier stops on an unread revoke before poll, without consuming it',async()=>{
  const s=setup(),active=await commission(s),q={...question};
  await active.sendQuestion(q);
  s.telegram.updates.push({update_id:1,message:{message_id:91,date:105,text:'CHOICE A',
    from:{id:40,is_bot:false},chat:{id:50,type:'private'},reply_to_message:{message_id:3}}});
  assert.equal(await active.consumeDecision(q),'RECEIPT_STORED');
  s.telegram.updates.push({update_id:2,message:{message_id:92,date:106,text:'ОТОЗВАТЬ',
    from:{id:40,is_bot:false},chat:{id:50,type:'private'},reply_to_message:{message_id:3}}});
  await assert.rejects(()=>active.verifyReceipt(1),e=>e.code==='RECEIPT_INBOX_NOT_FRESH');
  assert.equal((await active.state()).cursor,2);
  assert.equal((await active.state()).followups.size,0);
});
test('inbox unavailable, source changed or expiry cannot authorize old receipt',async()=>{
  const s=setup(),active=await commission(s),q={...question};
  await active.sendQuestion(q);
  s.telegram.updates.push({update_id:1,message:{message_id:91,date:105,text:'CHOICE A',
    from:{id:40,is_bot:false},chat:{id:50,type:'private'},reply_to_message:{message_id:3}}});
  assert.equal(await active.consumeDecision(q),'RECEIPT_STORED');
  const updates=s.telegram.getUpdates.bind(s.telegram);
  s.telegram.getUpdates=async()=>{throw new Error('inbox offline');};
  await assert.rejects(()=>active.verifyReceipt(1),/inbox offline/);
  s.telegram.getUpdates=updates;
  s.issue.currentQuestions=[{...q,version:2,digest:'c'.repeat(64)}];
  await assert.rejects(()=>active.verifyReceipt(1),e=>e.code==='RECEIPT_SOURCE_NOT_CURRENT');
  s.issue.currentQuestions=[q];
  const expired=new OwnerBridge({identity,telegram:s.telegram,issue:s.issue,
    journal:s.journal,runVerifier:active.runVerifier,clock:()=>1001,
    config:{mode:'ACTIVE',exclusiveConsumer:true,protectionVerified:true,run}});
  await assert.rejects(()=>expired.verifyReceipt(1),e=>e.code==='QUESTION_INVALID_OR_EXPIRED');
  assert.equal(s.receipts.length,1);
});
test('followup journal crash after event resumes cursor without duplicate send',async()=>{
  const s=setup(),active=await commission(s),q={...question};
  await active.sendQuestion(q);
  s.telegram.updates.push({update_id:1,message:{message_id:91,date:105,text:'CHOICE A',
    from:{id:40,is_bot:false},chat:{id:50,type:'private'},reply_to_message:{message_id:3}}});
  assert.equal(await active.consumeDecision(q),'RECEIPT_STORED');
  s.telegram.updates.push({update_id:2,message:{message_id:92,date:106,text:'REVOKE',
    from:{id:40,is_bot:false},chat:{id:50,type:'private'},reply_to_message:{message_id:3}}});
  const append=s.journal.append.bind(s.journal);let first=true;
  s.journal.append=async(snapshot,event)=>{
    if(first&&event.type==='CURSOR'&&event.next===3){
      first=false;throw new Error('crash after durable followup');
    }
    return append(snapshot,event);
  };
  await assert.rejects(()=>active.consumeDecision(q),/crash after durable followup/);
  assert.equal((await active.state()).cursor,2);
  assert.equal((await active.state()).followups.get(q.id).kind,'REVOKE');
  const sentBefore=s.telegram.sent.length;
  assert.equal(await active.consumeDecision(q),'OWNER_REVOKED');
  assert.equal((await active.state()).cursor,3);
  assert.equal(s.telegram.sent.length,sentBefore);
  assert.equal(s.receipts.length,1);
});
test('ambiguous question send can be terminally invalidated without a sent binding',async()=>{
  const s=setup(),active=await commission(s);
  const q={id:7,version:1,digest:'a'.repeat(64),prompt:'Choose one option\nA: First\nB: Second',options:['A','B'],expiresAt:1000};
  s.telegram.failText=q.prompt;
  await assert.rejects(()=>active.sendQuestion(q));
  assert.equal(await active.invalidate(q.id,'SEND_STATE_AMBIGUOUS'),'INVALIDATED');
  assert.equal((await active.state()).invalidated.has(q.id),true);
  await assert.rejects(()=>active.sendQuestion(q));
});

test('current receipt verification ignores earlier closed historical receipt',async()=>{
 const s=setup(),active=await commission(s),q1={...question};
 await active.sendQuestion(q1);
 s.telegram.updates.push({update_id:1,message:{message_id:91,date:105,text:'CHOICE A',
   from:{id:40,is_bot:false},chat:{id:50,type:'private'},reply_to_message:{message_id:3}}});
 assert.equal(await active.consumeDecision(q1),'RECEIPT_STORED');
 assert.equal(selectReviewableReceipt(await active.state(),[q1],110),1);
 const q2={...question,id:8,version:2,digest:'c'.repeat(64)};
 s.issue.currentQuestions=[q2]; // prior issue 7 is independently closed
 await active.sendQuestion(q2);
 const priorToSecond=await active.state();
 assert.throws(()=>selectReviewableReceipt(priorToSecond,[q2],110),
   e=>e.code==='REVIEW_CURRENT_RECEIPT_REQUIRED');
 s.telegram.updates.push({update_id:2,message:{message_id:92,date:106,text:'CHOICE B',
   from:{id:40,is_bot:false},chat:{id:50,type:'private'},reply_to_message:{message_id:5}}});
 assert.equal(await active.consumeDecision(q2),'RECEIPT_STORED');
 const state=await active.state();
 assert.equal(state.finalized.size,2);
 assert.equal(selectReviewableReceipt(state,[q2],110),2);
 assert.equal(await active.verifyReceipt(2),'REVIEWABLE');
 assert.throws(()=>selectReviewableReceipt(state,[],110),e=>e.code==='REVIEW_CURRENT_QUESTION_REQUIRED');
 assert.throws(()=>selectReviewableReceipt(state,[q1,q2],110),e=>e.code==='REVIEW_CURRENT_QUESTION_REQUIRED');
 assert.equal(s.receipts.length,2);
});
test('source cannot be open over 23 hours and cannot revive after 24h',async()=>{
 const q={...question,version:100,expiresAt:100+23*3600};
 assert.throws(()=>validateQuestion(q,110),e=>e.code==='QUESTION_INVALID_OR_EXPIRED');
 const within={...q,expiresAt:100+23*3600-1};
 assert.equal(validateQuestion(within,110).id,question.id);
 assert.throws(()=>validateQuestion(within,within.expiresAt),
   e=>e.code==='QUESTION_INVALID_OR_EXPIRED');
});
test('scheduled empty polls refresh poll freshness but do not extend the update-ID horizon',async()=>{
 const s=setup(),active=await commission(s);
 let now=110,polls=0;
 const original=s.telegram.getUpdates.bind(s.telegram);
 s.telegram.getUpdates=async offset=>{polls++;return original(offset);};
 const idle=new OwnerBridge({identity,telegram:s.telegram,issue:s.issue,journal:s.journal,
   runVerifier:active.runVerifier,clock:()=>now,config:{
     mode:'ACTIVE',exclusiveConsumer:true,protectionVerified:true,run}});
 for(let i=1;i<6*48;i++){
   now=110+i*1800;
   assert.deepEqual(await idle.observeIdleInbox(),[]);
 }
 const state=await idle.state();
 assert.equal(polls,6*48-1);
 assert.equal(state.cursor,1);
 assert.equal(state.inboxSeenAt,110+264*1800);
 assert.equal(state.lastUpdateAt,110);
 assert.equal(state.lastUpdateId,0);
 const fresh={...question,id:8,version:now-100,digest:'c'.repeat(64),expiresAt:now+3600};
 assert.equal(await idle.sendQuestion(fresh),'QUESTION_SENT');
});
test('six days without new Telegram updates stop despite successful scheduled idle polls',async()=>{
 const s=setup(),active=await commission(s);
 let now=110;
 const idle=new OwnerBridge({identity,telegram:s.telegram,issue:s.issue,journal:s.journal,
   runVerifier:active.runVerifier,clock:()=>now,config:{
     mode:'ACTIVE',exclusiveConsumer:true,protectionVerified:true,run}});
 for(let i=1;i<6*48;i++){
   now=110+i*1800;
   assert.deepEqual(await idle.observeIdleInbox(),[]);
 }
 now=110+6*86400;
 const fresh={...question,id:8,version:now-100,digest:'c'.repeat(64),expiresAt:now+3600};
 const before=s.telegram.sent.length;
 await assert.rejects(()=>idle.observeIdleInbox(),
   e=>e.code==='INBOX_OFFSET_GAP_MANUAL_REVIEW');
 await assert.rejects(()=>idle.sendQuestion(fresh),
   e=>e.code==='INBOX_OFFSET_GAP_MANUAL_REVIEW');
 const state=await idle.state();
 assert.equal(state.cursor,1);
 assert.equal(state.lastUpdateAt,110);
 assert.equal(state.inboxSeenAt,110+264*1800);
 assert.equal(s.telegram.sent.length,before);
});
test('23-hour polling outage stops before Telegram retention can expire updates',async()=>{
 const s=setup(),active=await commission(s),now=110+23*3600+1;
 const late=new OwnerBridge({identity,telegram:s.telegram,issue:s.issue,journal:s.journal,
   runVerifier:active.runVerifier,clock:()=>now,config:{
     mode:'ACTIVE',exclusiveConsumer:true,protectionVerified:true,run}});
 const fresh={...question,id:8,version:now-100,digest:'c'.repeat(64),expiresAt:now+3600};
 const before=s.telegram.sent.length;
 await assert.rejects(()=>late.observeIdleInbox(),
   e=>e.code==='INBOX_POLL_GAP_MANUAL_REVIEW');
 await assert.rejects(()=>late.sendQuestion(fresh),
   e=>e.code==='INBOX_POLL_GAP_MANUAL_REVIEW');
 assert.equal((await late.state()).cursor,1);
 assert.equal(s.telegram.sent.length,before);
});
test('idle inbox records new update activity once without acknowledging or advancing cursor',async()=>{
 const s=setup(),active=await commission(s);
 let now=110+3600;
 const idle=new OwnerBridge({identity,telegram:s.telegram,issue:s.issue,journal:s.journal,
   runVerifier:active.runVerifier,clock:()=>now,config:{
     mode:'ACTIVE',exclusiveConsumer:true,protectionVerified:true,run}});
 const activityBefore=s.journal.events.filter(e=>e.type==='INBOX_ACTIVITY').length;
 const update={update_id:1,message:{message_id:92,date:106,text:'unbound message',
   from:{id:40,is_bot:false},chat:{id:50,type:'private'}}};
 s.telegram.updates.push(update);
 assert.deepEqual(await idle.observeIdleInbox(),[update]);
 let state=await idle.state();
 assert.equal(state.cursor,1);
 assert.equal(state.lastUpdateAt,now);
 assert.equal(state.lastUpdateId,1);
 assert.equal(s.journal.events.filter(e=>e.type==='INBOX_ACTIVITY').length,activityBefore+1);
 now+=3600;
 assert.deepEqual(await idle.observeIdleInbox(),[update]);
 state=await idle.state();
 assert.equal(state.cursor,1);
 assert.equal(state.lastUpdateAt,110+3600);
 assert.equal(s.journal.events.filter(e=>e.type==='INBOX_ACTIVITY').length,activityBefore+1);
 assert.deepEqual(await s.telegram.getUpdates(state.cursor),[update]);
 assert.equal(s.journal.events.filter(e=>e.type==='CURSOR').length,1);
});
test('legacy journal derives update-ID activity from the check before its durable TEST reply',()=>{
 const state=reduce([
   {type:'ENROLL',...identity},
   {type:'TEST_INTENT'},
   {type:'TEST_BOUND',messageId:1,sentAt:100},
   {type:'INBOX_CHECK',at:110},
   {type:'TEST_REPLY_SEEN',updateId:0,messageId:2},
   {type:'TEST_ACK_INTENT'},
   {type:'TEST_ACKED'},
   {type:'CURSOR',next:1},
   {type:'TEST_COMPLETE',run},
   {type:'ACTIVATE'}
 ]);
 assert.equal(state.mode,'ACTIVE');
 assert.equal(state.cursor,1);
 assert.equal(state.lastUpdateAt,110);
 assert.equal(state.lastUpdateId,0);
});
test('manual recovery assessment is read-only, tip-pinned, repeatable and refuses to resume',async()=>{
 const s=setup(),active=await commission(s);
 const tip='a'.repeat(40),snapshot=s.journal.read.bind(s.journal);
 s.journal.read=async()=>({...await snapshot(),tip});
 s.issue.currentQuestions=[];
 const before=structuredClone(s.journal.events),sent=s.telegram.sent.length;
 let offset=null;
 s.telegram.getUpdates=async value=>{offset=value;return [];};
 const late=new OwnerBridge({identity,telegram:s.telegram,issue:s.issue,journal:s.journal,
   runVerifier:active.runVerifier,clock:()=>110+23*3600+1,config:{
     mode:'ACTIVE',exclusiveConsumer:true,protectionVerified:true,run}});
 assert.equal(await late.assessInboxRecovery(tip),'RECOVERY_MANUAL_REVIEW_REQUIRED');
 assert.equal(offset,0);
 assert.equal(await late.assessInboxRecovery(tip),'RECOVERY_MANUAL_REVIEW_REQUIRED');
 assert.deepEqual(s.journal.events,before);
 assert.equal(s.telegram.sent.length,sent);
 assert.equal((await late.state()).cursor,1);
});
test('manual recovery assessment refuses changed tip, open questions and pending queue',async()=>{
 const s=setup(),active=await commission(s),tip='b'.repeat(40);
 const original=s.journal.read.bind(s.journal);
 let currentTip=tip;
 s.journal.read=async()=>({...await original(),tip:currentTip});
 s.issue.currentQuestions=[];
 const late=new OwnerBridge({identity,telegram:s.telegram,issue:s.issue,journal:s.journal,
   runVerifier:active.runVerifier,clock:()=>110+23*3600+1,config:{
     mode:'ACTIVE',exclusiveConsumer:true,protectionVerified:true,run}});
 await assert.rejects(()=>late.assessInboxRecovery('bad'),e=>e.code==='RECOVERY_TIP_INVALID');
 await assert.rejects(()=>late.assessInboxRecovery('c'.repeat(40)),e=>e.code==='RECOVERY_TIP_CHANGED');
 s.issue.currentQuestions=[question];
 await assert.rejects(()=>late.assessInboxRecovery(tip),e=>e.code==='RECOVERY_OPEN_QUESTIONS');
 s.issue.currentQuestions=[];
 const pending={update_id:1,message:{message_id:9,date:110,text:'/help',
   from:{id:40,is_bot:false},chat:{id:50,type:'private'}}};
 s.telegram.updates.push(pending);
 await assert.rejects(()=>late.assessInboxRecovery(tip),e=>e.code==='RECOVERY_PENDING_UPDATES');
 s.telegram.updates=[];
 const oldGet=s.telegram.getUpdates.bind(s.telegram);
 s.telegram.getUpdates=async offset=>{currentTip='d'.repeat(40);return oldGet(offset);};
 await assert.rejects(()=>late.assessInboxRecovery(tip),e=>e.code==='RECOVERY_TIP_CHANGED');
 assert.equal((await late.state()).cursor,1);
});
test('manual recovery assessment refuses ambiguous sends and unfinished receipts',async()=>{
 const s=setup(),active=await commission(s),tip='a'.repeat(40);
 const read=s.journal.read.bind(s.journal);
 s.journal.read=async()=>({...await read(),tip});
 s.issue.currentQuestions=[];
 const late=new OwnerBridge({identity,telegram:s.telegram,issue:s.issue,journal:s.journal,
   runVerifier:active.runVerifier,clock:()=>110+23*3600+1,config:{
     mode:'ACTIVE',exclusiveConsumer:true,protectionVerified:true,run}});
 await s.journal.append(await s.journal.read(),{type:'SEND_INTENT',questionId:7,
   version:question.version,digest:question.digest});
 await assert.rejects(()=>late.assessInboxRecovery(tip),e=>e.code==='RECOVERY_UNSETTLED_JOURNAL');
});
test('rollback disables future operation',async()=>{
  const s=setup();await s.bridge.enroll();assert.equal(await s.bridge.rollback(),'OFF');
  await assert.rejects(()=>s.bridge.beginTest(),e=>e.code==='MODE_OFF');
});
