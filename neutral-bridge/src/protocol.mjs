export const VERSION = 1;
export const DECISIONS = new Set(['CHOICE', 'REJECT', 'CLARIFY', 'REVOKE']);
export class Stop extends Error { constructor(code) { super(code); this.code=code; } }
const text=(v,max=256)=>typeof v==='string'&&v.length>0&&v.length<=max&&!/[\u0000-\u001f\u007f]/.test(v);
const positive=v=>Number.isSafeInteger(v)&&v>0;
const sha256=v=>typeof v==='string'&&/^[0-9a-f]{64}$/.test(v);

export function validateIdentity(i) {
  if(!i||!positive(i.botId)||!positive(i.ownerId)||!positive(i.privateChatId)||!positive(i.epoch))
    throw new Stop('IDENTITY_INVALID');
  return Object.freeze({botId:i.botId,ownerId:i.ownerId,privateChatId:i.privateChatId,epoch:i.epoch});
}
export function validateQuestion(q,now) {
  const promptOk=typeof q?.prompt==='string'&&q.prompt.length>0&&q.prompt.length<=3000&&
    q.prompt===q.prompt.trim()&&!/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/.test(q.prompt);
  if(!q||!positive(q.id)||!positive(q.version)||!sha256(q.digest)||!promptOk||
    !Array.isArray(q.options)||q.options.length<1||q.options.length>8||
    q.options.some(x=>!text(x,64))||new Set(q.options).size!==q.options.length||
    !positive(q.expiresAt)||!positive(now)||now>=q.expiresAt||
    q.expiresAt-q.version>=23*3600||q.version>now) throw new Stop('QUESTION_INVALID_OR_EXPIRED');
  return Object.freeze({...q,options:Object.freeze([...q.options])});
}
export function validatePrivateSender(m,i,bot=false) {
  const s=m?.from,c=m?.chat;
  if(!m||!s||!c||c.type!=='private'||c.id!==i.privateChatId||
    s.id!==(bot?i.botId:i.ownerId)||s.is_bot!==bot||
    !positive(m.message_id)||!positive(m.date)) throw new Stop('SENDER_OR_CHAT_MISMATCH');
  return m;
}
export function parseDecision(m,q,i,b,now) {
  validatePrivateSender(m,i,false);
  if(!b||b.questionId!==q.id||b.version!==q.version||b.digest!==q.digest||
    m.reply_to_message?.message_id!==b.messageId||m.date<b.sentAt||m.date>now||m.date>q.expiresAt||now>=q.expiresAt)
    throw new Stop('REPLY_NOT_BOUND_TO_CURRENT_VERSION');
  if(typeof m.text!=='string') throw new Stop('DECISION_FORMAT_INVALID');
  const raw=m.text.trim().toUpperCase();
  const aliases={'НЕТ':'REJECT','УТОЧНИТЬ':'CLARIFY','ОТОЗВАТЬ':'REVOKE'};
  const normalized=aliases[raw]||raw;
  const choice=/^[A-H]$/.test(normalized)?normalized:null;
  const match=/^(CHOICE|REJECT|CLARIFY|REVOKE)(?: ([A-H]))?$/.exec(normalized);
  const kind=choice?'CHOICE':match?.[1],option=choice||match?.[2]||null;
  if(!kind) throw new Stop('DECISION_FORMAT_INVALID');
  if(kind==='CHOICE'&&(!option||!q.options.includes(option))) throw new Stop('OPTION_INVALID');
  if(kind!=='CHOICE'&&option) throw new Stop('UNEXPECTED_OPTION');
  if(!Number.isSafeInteger(m.update_id)||m.update_id<0) throw new Stop('UPDATE_ID_INVALID');
  return Object.freeze({kind,option:option||null,questionId:q.id,version:q.version,digest:q.digest,updateId:m.update_id});
}
function noteLegacyUpdate(s,updateId) {
  if(!Number.isSafeInteger(updateId)||updateId<0||updateId<s.cursor)
    throw new Stop('INBOX_ACTIVITY_INVALID');
  if(s.lastUpdateId===null||updateId>s.lastUpdateId) {
    if(s.inboxSeenAt===null) throw new Stop('INBOX_ACTIVITY_MISSING');
    s.lastUpdateAt=s.inboxSeenAt;s.lastUpdateId=updateId;
  }
}
export function reduce(events) {
  const s={epoch:null,enrollmentIdentity:null,enrolled:false,testIntent:false,ignoredStart:new Set(),testBinding:null,testReplySeen:null,testAckIntent:false,testAcked:false,testFinalRun:null,testComplete:false,cursor:0,inboxSeenAt:null,lastUpdateAt:null,lastUpdateId:null,disabled:false,
    intents:new Map(),questions:new Map(),receipts:new Map(),published:new Map(),finalized:new Map(),followups:new Map(),ackIntents:new Set(),acked:new Set(),invalidated:new Set(),mode:'OFF'};
  for(const e of events) {
    if(!e||typeof e.type!=='string') throw new Stop('JOURNAL_EVENT_INVALID');
    switch(e.type) {
      case 'ENROLL':
        if(s.enrolled) throw new Stop('ENROLL_TRANSITION_INVALID');
        s.enrollmentIdentity=validateIdentity({botId:e.botId,ownerId:e.ownerId,privateChatId:e.privateChatId,epoch:e.epoch});
        s.enrolled=true;s.epoch=e.epoch;break;
      case 'TEST_INTENT':
        if(!s.enrolled||s.testIntent) throw new Stop('TEST_TRANSITION_INVALID');
        s.testIntent=true;break;
      case 'TEST_BOUND':
        if(!s.testIntent||s.testBinding||!positive(e.messageId)||!positive(e.sentAt)) throw new Stop('TEST_TRANSITION_INVALID');
        s.testBinding={messageId:e.messageId,sentAt:e.sentAt};break;
      case 'TEST_START_DISPOSITION':
        if(!s.testBinding||!Number.isSafeInteger(e.updateId)||e.updateId<s.cursor||
          s.ignoredStart.has(e.updateId)||s.testComplete)
          throw new Stop('TEST_START_DISPOSITION_INVALID');
        noteLegacyUpdate(s,e.updateId);s.ignoredStart.add(e.updateId);break;
      case 'TEST_REPLY_SEEN':
        if(!s.testBinding||s.testReplySeen!==null||!Number.isSafeInteger(e.updateId)||
          e.updateId<s.cursor||!positive(e.messageId)) throw new Stop('TEST_REPLY_TRANSITION_INVALID');
        noteLegacyUpdate(s,e.updateId);s.testReplySeen={updateId:e.updateId,messageId:e.messageId};break;
      case 'TEST_ACK_INTENT':
        if(!s.testReplySeen||s.testAckIntent||s.testAcked)
          throw new Stop('TEST_ACK_TRANSITION_INVALID');
        s.testAckIntent=true;break;
      case 'TEST_ACKED':
        if(!s.testAckIntent||s.testAcked) throw new Stop('TEST_ACK_TRANSITION_INVALID');
        s.testAcked=true;break;
      case 'TEST_COMPLETE':
        if(!s.testBinding||s.testComplete||!s.testAcked||!s.testReplySeen||
          s.cursor<=s.testReplySeen.updateId||!e.run||
          !positive(e.run.runId)||!positive(e.run.attempt)||!positive(e.run.workflowId)||
          typeof e.run.sha!=='string'||!/^[0-9a-f]{40}$/.test(e.run.sha))
          throw new Stop('TEST_TRANSITION_INVALID');
        s.testFinalRun=Object.freeze({...e.run});s.testComplete=true;break;
      case 'ACTIVATE':
        if(!s.testComplete||!s.testFinalRun||!s.testAcked||s.mode!=='OFF') throw new Stop('ACTIVATION_FORBIDDEN');
        s.mode='ACTIVE';break;
      case 'SEND_INTENT':
        if(s.mode!=='ACTIVE'||!positive(e.questionId)||!positive(e.version)||!sha256(e.digest)||s.intents.has(e.questionId))
          throw new Stop('QUESTION_INTENT_INVALID');
        s.intents.set(e.questionId,{...e});break;
      case 'QUESTION_SENT':
        if(!s.intents.has(e.questionId)||!positive(e.messageId)||!positive(e.sentAt)||s.questions.has(e.questionId))
          throw new Stop('QUESTION_TRANSITION_INVALID');
        if(s.intents.get(e.questionId).version!==e.version||s.intents.get(e.questionId).digest!==e.digest)
          throw new Stop('QUESTION_VERSION_MISMATCH');
        s.questions.set(e.questionId,{...e});break;
      case 'RECEIPT':
        if(s.mode!=='ACTIVE'||!s.questions.has(e.questionId)||s.invalidated.has(e.questionId)||[...s.receipts.values()].some(r=>r.questionId===e.questionId)||
          (!Number.isSafeInteger(e.updateId)||e.updateId<0)||s.receipts.has(e.updateId)) throw new Stop('RECEIPT_TRANSITION_INVALID');
        noteLegacyUpdate(s,e.updateId);s.receipts.set(e.updateId,{...e});break;
      case 'RECEIPT_PUBLISHED':
        if(!s.receipts.has(e.updateId)||s.published.has(e.updateId)||!positive(e.commentId))
          throw new Stop('RECEIPT_PUBLISH_TRANSITION_INVALID');
        s.published.set(e.updateId,e.commentId);break;
      case 'RECEIPT_FINALIZED':
        if(!s.receipts.has(e.updateId)||!s.published.has(e.updateId)||!s.acked.has(e.updateId)||
          s.finalized.has(e.updateId)||s.cursor<=e.updateId||!e.run||
          !positive(e.run.runId)||!positive(e.run.attempt)||!positive(e.run.workflowId)||
          typeof e.run.sha!=='string'||!/^[0-9a-f]{40}$/.test(e.run.sha))
          throw new Stop('RECEIPT_FINALIZATION_INVALID');
        s.finalized.set(e.updateId,{...e.run});break;
      case 'FOLLOWUP':
        if(s.mode!=='ACTIVE'||!positive(e.questionId)||
          !Number.isSafeInteger(e.updateId)||e.updateId<s.cursor||
          !['REVOKE','CONFLICT'].includes(e.kind)||s.followups.has(e.questionId)||
          ![...s.receipts.values()].some(r=>r.questionId===e.questionId&&r.updateId<e.updateId))
          throw new Stop('FOLLOWUP_TRANSITION_INVALID');
        noteLegacyUpdate(s,e.updateId);s.followups.set(e.questionId,{updateId:e.updateId,kind:e.kind});break;
      case 'ACK_INTENT':
        if(!s.published.has(e.updateId)||s.ackIntents.has(e.updateId)||s.acked.has(e.updateId))
          throw new Stop('ACK_TRANSITION_INVALID');
        s.ackIntents.add(e.updateId);break;
      case 'ACKED':
        if(!s.ackIntents.has(e.updateId)||s.acked.has(e.updateId))
          throw new Stop('ACK_TRANSITION_INVALID');
        s.acked.add(e.updateId);break;
      case 'INVALIDATE':
        if((!s.questions.has(e.questionId)&&!s.intents.has(e.questionId))||s.invalidated.has(e.questionId)||!text(e.reason,64))
          throw new Stop('INVALIDATION_TRANSITION_INVALID');
        s.invalidated.add(e.questionId);break;
      case 'INBOX_ACTIVITY':
        if(!positive(e.at)||!Number.isSafeInteger(e.updateId)||e.updateId<0||
          e.updateId<s.cursor||(s.lastUpdateId!==null&&e.updateId<=s.lastUpdateId)||
          (s.lastUpdateAt!==null&&e.at<s.lastUpdateAt))
          throw new Stop('INBOX_ACTIVITY_INVALID');
        s.lastUpdateAt=e.at;s.lastUpdateId=e.updateId;break;
      case 'INBOX_CHECK':
        if(!positive(e.at)||s.inboxSeenAt!==null&&e.at<s.inboxSeenAt)
          throw new Stop('INBOX_CHECK_INVALID');
        s.inboxSeenAt=e.at;break;
      case 'CURSOR':
        if(!Number.isSafeInteger(e.next)||e.next<0||e.next<s.cursor) throw new Stop('CURSOR_REGRESSION');
        for(const updateId of s.receipts.keys()) if(updateId<e.next&&!s.acked.has(updateId))
          throw new Stop('CURSOR_BEFORE_ACK');
        s.cursor=e.next;break;
      case 'DISABLE': s.mode='OFF';s.disabled=true;break;
      default: throw new Stop('JOURNAL_EVENT_UNKNOWN');
    }
  }
  return s;
}

/** Select exactly the current finalized receipt. Historical replies never authorize
 * a new question and a closed question does not poison future verification. */
export function selectReviewableReceipt(state,questions,now) {
  if(!Array.isArray(questions)||questions.length!==1)
    throw new Stop('REVIEW_CURRENT_QUESTION_REQUIRED');
  const q=validateQuestion(questions[0],now);
  const matching=[...state.receipts.values()].filter(r=>r.questionId===q.id&&
    r.version===q.version&&r.digest===q.digest&&state.finalized.has(r.updateId));
  if(matching.length!==1||state.invalidated.has(q.id)||state.followups.has(q.id))
    throw new Stop('REVIEW_CURRENT_RECEIPT_REQUIRED');
  return matching[0].updateId;
}
