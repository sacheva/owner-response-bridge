import {randomBytes} from 'node:crypto';
import {Stop,validateIdentity,validatePrivateSender,validateQuestion,parseDecision,reduce} from './protocol.mjs';

const CONTROL='ТЕСТ · Проверка связи. Ответьте словом ТЕСТ. Решение не запрашивается.';
const TEST_ACK='ТЕСТ · Ответ получен и сохранён. Реальное решение не принималось.';
const LIVE_ACK='Решение записано. Для принятия требуется независимая сверка.';
const OUTCOME={CHOICE:'SAVED',REJECT:'REJECTED',CLARIFY:'CLARIFY',REVOKE:'REVOKED'};
const positive=v=>Number.isSafeInteger(v)&&v>0;
function verifiedSend(result,chatId,botId,expectedText) {
  if(!result||result.chat?.id!==chatId||result.chat?.type!=='private'||result.from?.id!==botId||result.from?.is_bot!==true||result.text!==expectedText||
    !positive(result.message_id)||!positive(result.date)) throw new Stop('SEND_RESULT_UNVERIFIED');
  return result;
}
function receiptPayload(decision,identity,run) {
  if(!run||!positive(run.runId)||!positive(run.attempt)||!positive(run.workflowId)||
    !/^[0-9a-f]{40}$/.test(run.sha)) throw new Stop('RUN_PROOF_INVALID');
  return {questionId:decision.questionId,decisionId:decision.questionId,version:decision.version,digest:decision.digest,
    epoch:identity.epoch,updateId:decision.updateId,intent:decision.kind,option:decision.option,
    outcome:OUTCOME[decision.kind],correlation:randomBytes(16).toString('hex'),
    run:{runId:run.runId,attempt:run.attempt,workflowId:run.workflowId,sha:run.sha}};
}

export class OwnerBridge {
  constructor({identity,telegram,issue,journal,runVerifier,clock,config}) {
    this.identity=validateIdentity(identity);this.telegram=telegram;this.issue=issue;
    this.journal=journal;this.runVerifier=runVerifier;this.clock=clock;this.config=Object.freeze({...config});
    if(!['OFF','COMMISSIONING','ACTIVE'].includes(config.mode)) throw new Stop('MODE_INVALID');
  }
  async state(){return reduce((await this.journal.read()).events);}
  async preflight(){
    const state=await this.state();
    if(this.config.mode==='OFF'||state.disabled) throw new Stop('MODE_OFF');
    if(state.enrolled&&(!state.enrollmentIdentity||
      ['botId','ownerId','privateChatId','epoch'].some(k=>state.enrollmentIdentity[k]!==this.identity[k])))
      throw new Stop('ENROLLMENT_IDENTITY_MISMATCH');
    if(this.config.exclusiveConsumer!==true||this.config.protectionVerified!==true)
      throw new Stop('PROTECTION_OR_CONSUMER_UNVERIFIED');
    const [bot,chat,webhook,app,protection]=await Promise.all([
      this.telegram.getMe(),this.telegram.getChat(this.identity.privateChatId),
      this.telegram.getWebhookInfo(),this.issue.verifyIdentity(),this.runVerifier.verifyProtection()
    ]);
    if(bot.id!==this.identity.botId||bot.is_bot!==true||chat.id!==this.identity.privateChatId||
      chat.type!=='private'||webhook.url!==''||app.verified!==true||protection!==true) throw new Stop('PREFLIGHT_FAILED');
    return state;
  }
  assertInboxCoverage(state,now=this.clock()){
    if(!Number.isSafeInteger(now)||now<=0) throw new Stop('INBOX_CLOCK_INVALID');
    if(state.cursor>0&&(state.inboxSeenAt===null||
      now<state.inboxSeenAt||now-state.inboxSeenAt>=23*3600))
      throw new Stop('INBOX_POLL_GAP_MANUAL_REVIEW');
    if(state.cursor>0&&(state.lastUpdateAt===null||
      now<state.lastUpdateAt||now-state.lastUpdateAt>=6*86400))
      throw new Stop('INBOX_OFFSET_GAP_MANUAL_REVIEW');
  }
  async observeInbox(state){
    this.assertInboxCoverage(state);
    const batch=await this.telegram.getUpdates(state.cursor);
    if(!Array.isArray(batch)||batch.length>100) throw new Stop('UPDATE_BATCH_INVALID');
    const ids=batch.map(update=>update?.update_id);
    if(ids.some(id=>!Number.isSafeInteger(id)||id<0))
      throw new Stop('UPDATE_ID_INVALID');
    if(ids.some(id=>id<state.cursor))
      throw new Stop('INBOX_UPDATE_SEQUENCE_REGRESSION');
    if(ids.length) {
      const latest=Math.max(...ids);
      if(state.lastUpdateId!==null&&latest<state.lastUpdateId)
        throw new Stop('INBOX_UPDATE_SEQUENCE_REGRESSION');
      if(state.lastUpdateId===null||latest>state.lastUpdateId)
        await this.journal.append(await this.journal.read(),{
          type:'INBOX_ACTIVITY',at:this.clock(),updateId:latest});
    }
    // Poll freshness is separate from update-ID activity. Empty polls do not
    // extend the one-week Telegram update-ID sequence horizon.
    const current=await this.state();
    if(current.inboxSeenAt===null||this.clock()-current.inboxSeenAt>=12*3600)
      await this.journal.append(await this.journal.read(),{
        type:'INBOX_CHECK',at:this.clock()});
    return batch;
  }
  async observeIdleInbox(){
    const state=await this.preflight();
    if(this.config.mode!=='ACTIVE'||state.mode!=='ACTIVE'||!state.testComplete)
      throw new Stop('LIVE_MODE_NOT_READY');
    return this.observeInbox(state);
  }
  // Diagnostic-only phase of manual recovery. It cannot reset, acknowledge or
  // advance the Telegram offset, append an event or authorize future sends.
  async assessInboxRecovery(expectedTip){
    if(typeof expectedTip!=='string'||!/^[0-9a-f]{40}$/.test(expectedTip))
      throw new Stop('RECOVERY_TIP_INVALID');
    const prior=await this.preflight();
    if(this.config.mode!=='ACTIVE'||prior.mode!=='ACTIVE'||!prior.testComplete||
       prior.disabled||prior.cursor===0) throw new Stop('RECOVERY_STATE_NOT_READY');
    const snapshot=await this.journal.read();
    if(snapshot.tip!==expectedTip) throw new Stop('RECOVERY_TIP_CHANGED');
    const state=reduce(snapshot.events);
    const now=this.clock();
    if(!positive(now)||(state.inboxSeenAt!==null&&now<state.inboxSeenAt)||
       (state.lastUpdateAt!==null&&now<state.lastUpdateAt))
      throw new Stop('RECOVERY_CLOCK_INVALID');
    if(state.inboxSeenAt!==null&&now-state.inboxSeenAt<23*3600&&
       state.lastUpdateAt!==null&&now-state.lastUpdateAt<6*86400)
      throw new Stop('RECOVERY_GAP_NOT_PRESENT');
    const receipts=[...state.receipts.values()];
    if(!state.testAcked||state.testAckIntent&&!state.testAcked||
       [...state.ackIntents].some(id=>!state.acked.has(id))||
       receipts.some(r=>!state.finalized.has(r.updateId))||
       state.followups.size>0||
       [...state.intents.keys()].some(id=>
         !state.invalidated.has(id)&&!receipts.some(r=>r.questionId===id&&state.finalized.has(r.updateId)))||
       [...state.questions.keys()].some(id=>
         !state.invalidated.has(id)&&!receipts.some(r=>r.questionId===id&&state.finalized.has(r.updateId))))
      throw new Stop('RECOVERY_UNSETTLED_JOURNAL');
    const questions=await this.issue.getOpenQuestions();
    if(!Array.isArray(questions)||questions.length>0)
      throw new Stop('RECOVERY_OPEN_QUESTIONS');
    // Offset 0 is observational: unlike an offset greater than a pending ID
    // it cannot acknowledge old updates or skip IDs after a week-long gap.
    const pending=await this.telegram.getUpdates(0);
    if(!Array.isArray(pending)||pending.length>100)
      throw new Stop('RECOVERY_QUEUE_UNVERIFIED');
    if(pending.length>0) throw new Stop('RECOVERY_PENDING_UPDATES');
    const after=await this.journal.read();
    if(after.tip!==expectedTip) throw new Stop('RECOVERY_TIP_CHANGED');
    // A currently empty queue cannot prove Telegram retained messages >24h.
    // Independent 00/owner reconciliation is mandatory before ANY new epoch.
    return 'RECOVERY_MANUAL_REVIEW_REQUIRED';
  }
  async enroll(){
    await this.preflight();const snap=await this.journal.read();
    if(snap.events.length) throw new Stop('JOURNAL_ALREADY_INITIALIZED');
    await this.journal.append(snap,{type:'ENROLL',...this.identity});
    return 'ENROLLED';
  }
  async beginTest(){
    const state=await this.preflight();
    if(!state.enrolled||this.config.mode!=='COMMISSIONING') throw new Stop('COMMISSIONING_NOT_ALLOWED');
    if(state.testIntent) { if(state.testBinding) return 'TEST_ALREADY_BOUND'; throw new Stop('TEST_SEND_AMBIGUOUS'); }
    await this.journal.append(await this.journal.read(),{type:'TEST_INTENT'});
    const sent=verifiedSend(await this.telegram.sendMessage(this.identity.privateChatId,CONTROL,{forceReply:true}),
      this.identity.privateChatId,this.identity.botId,CONTROL);
    await this.journal.append(await this.journal.read(),{type:'TEST_BOUND',messageId:sent.message_id,sentAt:sent.date});
    return 'TEST_WAITING_REPLY';
  }
  async consumeTestReply(){
    const state=await this.preflight();
    if(!state.testBinding||state.testComplete) throw new Stop('TEST_NOT_WAITING');
    // A verified ACK is durable. Finish without sending it again after a crash.
    if(state.testAckIntent&&!state.testAcked) throw new Stop('TEST_ACK_AMBIGUOUS_MANUAL_REVIEW');
    if(state.testAcked) {
      if(!state.testReplySeen) throw new Stop('TEST_STATE_INVALID');
      if(state.cursor<=state.testReplySeen.updateId)
        await this.journal.append(await this.journal.read(),{type:'CURSOR',next:state.testReplySeen.updateId+1});
      await this.journal.append(await this.journal.read(),{type:'TEST_COMPLETE',run:this.config.run});
      return 'TEST_PASSED';
    }
    if(state.testReplySeen&&!state.testAckIntent) {
      // The reply itself is already durable: never depend on refetching the update
      // or posting a second control TEST after an interrupted journal append.
      await this.journal.append(await this.journal.read(),{type:'TEST_ACK_INTENT'});
      verifiedSend(await this.telegram.sendMessage(this.identity.privateChatId,TEST_ACK),
        this.identity.privateChatId,this.identity.botId,TEST_ACK);
      await this.journal.append(await this.journal.read(),{type:'TEST_ACKED'});
      await this.journal.append(await this.journal.read(),{
        type:'CURSOR',next:state.testReplySeen.updateId+1});
      await this.journal.append(await this.journal.read(),{
        type:'TEST_COMPLETE',run:this.config.run});
      return 'TEST_PASSED';
    }
    const batch=await this.observeInbox(state);
    if(!batch.length) return 'TEST_WAITING_REPLY';
    for(const update of batch) {
      const current=await this.state(),message=update?.message;
      if(!Number.isSafeInteger(update?.update_id)||update.update_id<current.cursor)
        throw new Stop('UPDATE_ID_INVALID');
      validatePrivateSender(message,this.identity);
      if(message.text==='/start'&&!message.reply_to_message) {
        if(!current.ignoredStart.has(update.update_id))
          await this.journal.append(await this.journal.read(),{type:'TEST_START_DISPOSITION',updateId:update.update_id});
        await this.journal.append(await this.journal.read(),{type:'CURSOR',next:update.update_id+1});
        continue;
      }
      if(message.text!=='ТЕСТ'||message.reply_to_message?.message_id!==state.testBinding.messageId||
        message.date<state.testBinding.sentAt||message.date>this.clock()) throw new Stop('TEST_REPLY_NOT_BOUND');
      if(current.testReplySeen!==null) throw new Stop('TEST_REPLY_ALREADY_RECORDED');
      await this.journal.append(await this.journal.read(),{type:'TEST_REPLY_SEEN',
        updateId:update.update_id,messageId:message.message_id});
      await this.journal.append(await this.journal.read(),{type:'TEST_ACK_INTENT'});
      verifiedSend(await this.telegram.sendMessage(this.identity.privateChatId,TEST_ACK),
        this.identity.privateChatId,this.identity.botId,TEST_ACK);
      await this.journal.append(await this.journal.read(),{type:'TEST_ACKED'});
      await this.journal.append(await this.journal.read(),{type:'CURSOR',next:update.update_id+1});
      await this.journal.append(await this.journal.read(),{type:'TEST_COMPLETE',run:this.config.run});
      return 'TEST_PASSED';
    }
    return 'TEST_WAITING_REPLY';
  }
  async activate(){
    if(this.config.mode!=='ACTIVE') throw new Stop('ACTIVE_MODE_NOT_CONFIGURED');
    const state=await this.preflight();
    if(!state.testComplete||!state.testFinalRun||!state.testAcked) throw new Stop('TEST_REQUIRED');
    if(!this.runVerifier||await this.runVerifier.verify(state.testFinalRun)!==true)
      throw new Stop('TEST_SUCCESSFUL_RUN_NOT_VERIFIED');
    await this.journal.append(await this.journal.read(),{type:'ACTIVATE'});
    return 'ACTIVE';
  }
  async sendQuestion(rawQuestion){
    const state=await this.preflight();
    if(this.config.mode!=='ACTIVE'||state.mode!=='ACTIVE'||!state.testComplete) throw new Stop('LIVE_MODE_NOT_READY');
    this.assertInboxCoverage(state);
    const q=validateQuestion(rawQuestion,this.clock());
    if(state.questions.has(q.id)) return 'QUESTION_ALREADY_SENT';
    if(state.intents.has(q.id)) throw new Stop('QUESTION_SEND_AMBIGUOUS');
    await this.journal.append(await this.journal.read(),{type:'SEND_INTENT',questionId:q.id,version:q.version,digest:q.digest});
    const sent=verifiedSend(await this.telegram.sendMessage(this.identity.privateChatId,q.prompt,{forceReply:true}),
      this.identity.privateChatId,this.identity.botId,q.prompt);
    await this.journal.append(await this.journal.read(),{type:'QUESTION_SENT',questionId:q.id,
      version:q.version,digest:q.digest,messageId:sent.message_id,sentAt:sent.date});
    return 'QUESTION_SENT';
  }
  async finishReceipt(receipt,state) {
    if(state.finalized.has(receipt.updateId)) {
      if(state.cursor<=receipt.updateId) throw new Stop('RECEIPT_FINALIZATION_CURSOR_INVALID');
      return 'RECEIPT_STORED';
    }
    const existing=state.published.get(receipt.updateId);
    let commentId=existing;
    if(receipt.intent==='REVOKE'&&!state.invalidated.has(receipt.questionId)) {
      await this.journal.append(await this.journal.read(),{type:'INVALIDATE',questionId:receipt.questionId,reason:'OWNER_REVOKED'});
      state=await this.state();
    }
    if(!commentId) {
      const {type,questionId,...payload}=receipt;
      commentId=await this.issue.appendReceipt(payload);
      if(!positive(commentId)) throw new Stop('ISSUE_RECEIPT_NOT_CONFIRMED');
      await this.journal.append(await this.journal.read(),{type:'RECEIPT_PUBLISHED',
        updateId:receipt.updateId,commentId});
      state=await this.state();
    }
    if(state.ackIntents.has(receipt.updateId)&&!state.acked.has(receipt.updateId))
      throw new Stop('ACK_AMBIGUOUS_MANUAL_REVIEW');
    if(!state.ackIntents.has(receipt.updateId)) {
      await this.journal.append(await this.journal.read(),{type:'ACK_INTENT',updateId:receipt.updateId});
      verifiedSend(await this.telegram.sendMessage(this.identity.privateChatId,LIVE_ACK),
        this.identity.privateChatId,this.identity.botId,LIVE_ACK);
      await this.journal.append(await this.journal.read(),{type:'ACKED',updateId:receipt.updateId});
    }
    const after=await this.state();
    if(after.cursor<=receipt.updateId)
      await this.journal.append(await this.journal.read(),{type:'CURSOR',next:receipt.updateId+1});
    await this.journal.append(await this.journal.read(),{
      type:'RECEIPT_FINALIZED',updateId:receipt.updateId,run:this.config.run});
    return 'RECEIPT_STORED';
  }
  async assertCurrentQuestion(q){
    const latest=await this.issue.getOpenQuestions();
    if(latest.length!==1||latest[0].id!==q.id||latest[0].version!==q.version||latest[0].digest!==q.digest){
      await this.invalidate(q.id,'SOURCE_CHANGED_OR_CLOSED');
      throw new Stop('QUESTION_SOURCE_CHANGED');
    }
  }
  async consumeFollowup(q,state,binding) {
    const prior=[...state.receipts.values()].find(r=>r.questionId===q.id);
    if(!prior) throw new Stop('FOLLOWUP_WITHOUT_RECEIPT');
    const recorded=state.followups.get(q.id);
    if(recorded) {
      // Resume a crash between durable followup and cursor advance.
      if(state.cursor<=recorded.updateId)
        await this.journal.append(await this.journal.read(),{
          type:'CURSOR',next:recorded.updateId+1});
      return recorded.kind==='REVOKE'?'OWNER_REVOKED':'OWNER_CONFLICT_MANUAL_REVIEW';
    }
    if(!binding||binding.version!==q.version||binding.digest!==q.digest||
      state.invalidated.has(q.id)) throw new Stop('FOLLOWUP_SOURCE_NOT_CURRENT');
    await this.assertCurrentQuestion(q);
    const batch=await this.observeInbox(state);
    if(!batch.length) return 'IDLE';
    const update=batch[0];
    if(!Number.isSafeInteger(update?.update_id)||update.update_id<state.cursor)
      throw new Stop('UPDATE_ID_INVALID');
    const decision=parseDecision({...update.message,update_id:update.update_id},
      q,this.identity,binding,this.clock());
    const kind=decision.kind==='REVOKE'?'REVOKE':'CONFLICT';
    // No second issue receipt, approval, decision or acknowledgement is emitted.
    await this.assertCurrentQuestion(q);
    await this.journal.append(await this.journal.read(),{
      type:'FOLLOWUP',questionId:q.id,updateId:decision.updateId,kind,
      replyKind:decision.kind,replyOption:decision.option,
      sourceVersion:q.version,sourceDigest:q.digest});
    await this.journal.append(await this.journal.read(),{
      type:'CURSOR',next:decision.updateId+1});
    return kind==='REVOKE'?'OWNER_REVOKED':'OWNER_CONFLICT_MANUAL_REVIEW';
  }
  async consumeDecision(rawQuestion){
    const state=await this.preflight();
    if(this.config.mode!=='ACTIVE'||state.mode!=='ACTIVE') throw new Stop('LIVE_MODE_NOT_READY');
    // Recover a durable receipt before reading a new update. Never repeat an ambiguous ACK.
    const pending=[...state.receipts.values()].filter(r=>!state.finalized.has(r.updateId)).sort((a,b)=>a.updateId-b.updateId);
    if(pending.length) return this.finishReceipt(pending[0],state);
    const q=validateQuestion(rawQuestion,this.clock()),binding=state.questions.get(q.id);
    if([...state.receipts.values()].some(r=>r.questionId===q.id))
      return this.consumeFollowup(q,state,binding);
    if(!binding||state.invalidated.has(q.id)) throw new Stop('QUESTION_VERSION_NOT_CURRENT');
    if(binding.version!==q.version||binding.digest!==q.digest){
      await this.invalidate(q.id,'SOURCE_VERSION_CHANGED');
      throw new Stop('QUESTION_VERSION_NOT_CURRENT');
    }
    await this.assertCurrentQuestion(q);
    const batch=await this.observeInbox(state);
    if(!batch.length) return 'IDLE';
    const update=batch[0];
    if(!Number.isSafeInteger(update?.update_id)||update.update_id<state.cursor) throw new Stop('UPDATE_ID_INVALID');
    const decision=parseDecision({...update.message,update_id:update.update_id},q,this.identity,binding,this.clock());
    const receipt=receiptPayload(decision,this.identity,this.config.run);
    await this.assertCurrentQuestion(q);
    await this.journal.append(await this.journal.read(),{type:'RECEIPT',...receipt});
    if(decision.kind==='REVOKE')
      await this.journal.append(await this.journal.read(),{type:'INVALIDATE',questionId:q.id,reason:'OWNER_REVOKED'});
    return this.finishReceipt(receipt,await this.state());
  }
  async verifyReceipt(updateId){
    // Verification is read-only and requires a fresh identity, source and inbox.
    const state=await this.preflight(),receipt=state.receipts.get(updateId);
    const finalRun=state.finalized.get(updateId);
    if(!receipt||!state.published.has(updateId)||!state.acked.has(updateId)||
      !finalRun||state.cursor<=updateId||receipt.epoch!==this.identity.epoch||
      state.invalidated.has(receipt.questionId)||state.followups.has(receipt.questionId))
      throw new Stop('RECEIPT_NOT_COMPLETE');
    // The originating run may have failed after journaling. Do not erase its
    // immutable evidence; independently verify the successful finalizing run.
    if(!this.runVerifier||await this.runVerifier.verify(finalRun)!==true)
      throw new Stop('RUN_PROOF_NOT_VERIFIED');
    if(!this.issue?.verifyPublishedReceipt||
      await this.issue.verifyPublishedReceipt(receipt,state.published.get(updateId))!==true)
      throw new Stop('RECEIPT_SOURCE_OR_COMMENT_UNVERIFIED');
    const latest=await this.issue.getOpenQuestions();
    if(latest.length!==1||latest[0].id!==receipt.questionId||
      latest[0].version!==receipt.version||latest[0].digest!==receipt.digest)
      throw new Stop('RECEIPT_SOURCE_NOT_CURRENT');
    validateQuestion(latest[0],this.clock()); // Expiry is a hard review boundary.
    this.assertInboxCoverage(state);
    if(state.inboxSeenAt===null||this.clock()-state.inboxSeenAt>=23*3600)
      throw new Stop('INBOX_COVERAGE_NOT_FRESH');
    const unread=await this.telegram.getUpdates(state.cursor);
    if(!Array.isArray(unread)||unread.length>100||unread.length>0)
      throw new Stop('RECEIPT_INBOX_NOT_FRESH');
    return 'REVIEWABLE';
  }
  async invalidate(questionId,reason){
    await this.preflight();
    const state=await this.state();
    if(!state.questions.has(questionId)&&!state.intents.has(questionId)) throw new Stop('QUESTION_UNKNOWN');
    if(state.invalidated.has(questionId)) return 'ALREADY_INVALIDATED';
    await this.journal.append(await this.journal.read(),{type:'INVALIDATE',questionId,reason});
    return 'INVALIDATED';
  }
  async rollback(){
    const snapshot=await this.journal.read(),state=reduce(snapshot.events);
    if(snapshot.events.length&&!state.disabled) await this.journal.append(snapshot,{type:'DISABLE'});
    return 'OFF';
  }
}
