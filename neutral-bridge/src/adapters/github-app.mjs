import {createPrivateKey,sign,createHash} from 'node:crypto';
import {Stop} from '../protocol.mjs';
const GH='https://api.github.com';
const b64url=value=>Buffer.from(value).toString('base64url');
const positive=v=>Number.isSafeInteger(v)&&v>0;
const sha40=v=>typeof v==='string'&&/^[0-9a-f]{40}$/.test(v);

function parseUniqueJson(source) {
  let i=0;
  const ws=()=>{while(i<source.length&&/\s/.test(source[i]))i++;};
  function stringValue(){
    const start=i;
    if(source[i]!=='"') throw new Stop('QUESTION_JSON_INVALID');
    i++;
    while(i<source.length){
      if(source[i]==='\\'){i+=2;continue;}
      if(source[i]==='"'){i++;try{return JSON.parse(source.slice(start,i));}catch{throw new Stop('QUESTION_JSON_INVALID');}}
      i++;
    }
    throw new Stop('QUESTION_JSON_INVALID');
  }
  function value(){
    ws();const ch=source[i];
    if(ch==='"') return stringValue();
    if(ch==='{'){
      i++;ws();const out={};
      if(source[i]==='}'){i++;return out;}
      while(i<source.length){
        ws();const key=stringValue();
        if(Object.hasOwn(out,key)) throw new Stop('QUESTION_DUPLICATE_KEY');
        ws();if(source[i++]!==':')throw new Stop('QUESTION_JSON_INVALID');
        out[key]=value();ws();
        if(source[i]==='}'){i++;return out;}
        if(source[i++]!==',')throw new Stop('QUESTION_JSON_INVALID');
      }
      throw new Stop('QUESTION_JSON_INVALID');
    }
    if(ch==='['){
      i++;ws();const out=[];
      if(source[i]===']'){i++;return out;}
      while(i<source.length){out.push(value());ws();if(source[i]===']'){i++;return out;}if(source[i++]!==',')throw new Stop('QUESTION_JSON_INVALID');}
      throw new Stop('QUESTION_JSON_INVALID');
    }
    for(const literal of ['true','false','null']) if(source.startsWith(literal,i)){i+=literal.length;return JSON.parse(literal);}
    const number=/^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/.exec(source.slice(i));
    if(number){i+=number[0].length;const n=Number(number[0]);if(!Number.isFinite(n))throw new Stop('QUESTION_JSON_INVALID');return n;}
    throw new Stop('QUESTION_JSON_INVALID');
  }
  const result=value();ws();if(i!==source.length)throw new Stop('QUESTION_JSON_INVALID');return result;
}

export class GitHubAppIssueAdapter {
  constructor({appId,appBotUserId,installationId,repositoryOwner,repositoryName,repositoryId,issueNumber,ownerLogin,privateKey,fetchImpl=fetch}) {
    if(!positive(appId)||!positive(appBotUserId)||!positive(installationId)||!positive(repositoryId)||
      !positive(issueNumber)||!/^[A-Za-z0-9_.-]+$/.test(ownerLogin)||!/^[A-Za-z0-9_.-]+$/.test(repositoryOwner)||!/^[A-Za-z0-9_.-]+$/.test(repositoryName)||
      typeof privateKey!=='string'||!privateKey.includes('PRIVATE KEY')) throw new Stop('APP_CONFIG_INVALID');
    this.appId=appId;this.appBotUserId=appBotUserId;this.installationId=installationId;
    this.owner=repositoryOwner;this.repo=repositoryName;this.repositoryId=repositoryId;this.issue=issueNumber;this.ownerLogin=ownerLogin;
    this.privateKey=createPrivateKey(privateKey);this.fetch=fetchImpl;this.token=null;this.expiresAt=0;
  }
  jwt(now=Math.floor(Date.now()/1000)) {
    const header=b64url(JSON.stringify({alg:'RS256',typ:'JWT'}));
    const payload=b64url(JSON.stringify({iat:now-30,exp:now+540,iss:this.appId}));
    const unsigned=header+'.'+payload;
    return unsigned+'.'+sign('RSA-SHA256',Buffer.from(unsigned),this.privateKey).toString('base64url');
  }
  async raw(path,{method='GET',body,token}={}) {
    let response;
    try {
      response=await this.fetch(GH+path,{method,headers:{...(token?{authorization:'Bearer '+token}:{}),
        accept:'application/vnd.github+json','x-github-api-version':'2022-11-28',
        'content-type':'application/json'},body:body===undefined?undefined:JSON.stringify(body),
        redirect:'error',signal:AbortSignal.timeout(15000)});
    } catch {throw new Stop('GITHUB_APP_UNAVAILABLE');}
    if(!response.ok) throw new Stop('GITHUB_APP_HTTP_FAILURE');
    try{return await response.json();}catch{throw new Stop('GITHUB_APP_RESPONSE_INVALID');}
  }
  async request(path,{method='GET',body,token=this.token}={}) {
    const prefix='/repos/'+this.owner+'/'+this.repo;
    const comments=prefix+'/issues/'+this.issue+'/comments?per_page=100';
    const paged=path.startsWith(comments+'&page=')&&/^[1-9][0-9]*$/.test(path.slice((comments+'&page=').length));
    const commentPrefix=prefix+'/issues/comments/';
    const commentRead=path.startsWith(commentPrefix)&&/^[1-9][0-9]*$/.test(path.slice(commentPrefix.length));
    const read=method==='GET'&&(path===prefix||path===comments||paged||commentRead);
    const write=method==='POST'&&path===prefix+'/issues/'+this.issue+'/comments';
    if(!read&&!write) throw new Stop('APP_ENDPOINT_FORBIDDEN');
    return this.raw(path,{method,body,token});
  }
  async refreshToken() {
    const data=await this.raw('/app/installations/'+this.installationId+'/access_tokens',{
      method:'POST',token:this.jwt(),
      body:{repository_ids:[this.repositoryId],permissions:{issues:'write'}}
    });
    if(typeof data.token!=='string'||!data.token||!Number.isFinite(Date.parse(data.expires_at))||
      Date.parse(data.expires_at)<=Date.now()+60000||data.permissions?.issues!=='write'||
      data.permissions?.metadata!=='read'||Object.keys(data.permissions||{}).some(k=>!['issues','metadata'].includes(k))||!Array.isArray(data.repositories)||
      data.repositories.length!==1||data.repositories[0]?.id!==this.repositoryId)
      throw new Stop('APP_TOKEN_SCOPE_UNVERIFIED');
    this.token=data.token;this.expiresAt=Date.parse(data.expires_at);
  }
  async ready(){if(!this.token||Date.now()+60000>=this.expiresAt) await this.refreshToken();}
  async verifyIdentity(){
    const jwt=this.jwt();
    const [app,installation]=await Promise.all([
      this.raw('/app',{token:jwt}),this.raw('/app/installations/'+this.installationId,{token:jwt})
    ]);
    if(app.id!==this.appId||installation.id!==this.installationId||installation.app_id!==this.appId||!installation.permissions||installation.permissions.issues!=='write'||
      Object.keys(installation.permissions).some(k=>!['issues','metadata'].includes(k))||
      (installation.permissions.metadata!==undefined&&installation.permissions.metadata!=='read')||
      typeof app.slug!=='string'||!/^[a-z0-9-]+$/.test(app.slug)) throw new Stop('APP_INSTALLATION_IDENTITY_INVALID');
    // Use the stable account ID and the scoped installation token, not anonymous slug lookup.
    await this.ready();
    const bot=await this.raw('/user/'+this.appBotUserId,{token:this.token});
    if(bot.id!==this.appBotUserId||bot.type!=='Bot'||bot.login!==app.slug+'[bot]')
      throw new Stop('APP_BOT_IDENTITY_INVALID');
    const installed=await this.raw('/installation/repositories?per_page=100',{token:this.token});
    if(installed.total_count!==1||!Array.isArray(installed.repositories)||
      installed.repositories.length!==1||installed.repositories[0]?.id!==this.repositoryId)
      throw new Stop('APP_INSTALLATION_REPOSITORIES_INVALID');
    const repository=await this.request('/repos/'+this.owner+'/'+this.repo);
    if(repository.id!==this.repositoryId||repository.full_name!==this.owner+'/'+this.repo||
      repository.private!==true||repository.permissions?.push===true||repository.permissions?.admin===true)
      throw new Stop('APP_REPOSITORY_IDENTITY_INVALID');
    return {verified:true,appId:app.id,installationId:installation.id,botUserId:bot.id};
  }
  async readIssueComments(){
    await this.verifyIdentity();
    const all=[],seen=new Set(),base='/repos/'+this.owner+'/'+this.repo+'/issues/'+this.issue+'/comments?per_page=100';
    for(let page=1;page<=50;page++){
      const rows=await this.request(base+'&page='+page);
      if(!Array.isArray(rows)||rows.length>100) throw new Stop('ISSUE_INVENTORY_INVALID');
      for(const row of rows){
        if(!positive(row?.id)||seen.has(row.id)||row.issue_url!==GH+'/repos/'+this.owner+'/'+this.repo+'/issues/'+this.issue)
          throw new Stop('ISSUE_INVENTORY_INVALID');
        seen.add(row.id);all.push(row);
      }
      if(rows.length<100) return all;
    }
    throw new Stop('ISSUE_INVENTORY_LIMIT');
  }
  async getOpenQuestions(now=Math.floor(Date.now()/1000)){
    if(!positive(now)) throw new Stop('QUESTION_CLOCK_INVALID');
    const rows=await this.readIssueComments();
    const trusted=row=>row?.user?.login===this.ownerLogin&&row.user?.type==='User'&&row.author_association==='OWNER';
    const active=[];
    for(const row of rows){
      if(!trusted(row)||!positive(row.id)||typeof row.body!=='string'||!row.body.startsWith('OWNER DECISION\n')) continue;
      const updated=Date.parse(row.updated_at);
      if(!Number.isFinite(updated)||! /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(row.updated_at||'')) continue;
      const raw=row.body.slice('OWNER DECISION\n'.length);
      let data;
      try{data=parseUniqueJson(raw);}catch{continue;}
      const keys=['safe','scope','question','options','recommended','consequences','expires_at'];
      const printable=(v,max)=>typeof v==='string'&&v.length>0&&v.length<=max&&v===v.trim()&&[...v].every(ch=>ch.codePointAt(0)>=32&&(ch.codePointAt(0)<127||ch.codePointAt(0)>159));
      if(!data||Array.isArray(data)||Object.keys(data).sort().join(',')!==[...keys].sort().join(',')||
        data.safe!==true||data.scope!=='reversible_project'||
        !printable(data.question,400)||!printable(data.consequences,400)||
        !positive(data.expires_at)||data.expires_at<=Math.floor(updated/1000)||data.expires_at<=now||data.expires_at>253402300799||
        !data.options||typeof data.options!=='object'||Array.isArray(data.options)) continue;
      const optionKeys=Object.keys(data.options);
      if(optionKeys.length<1||optionKeys.length>8||optionKeys.some(k=>!/^[A-H]$/.test(k)||
        !printable(data.options[k],200))||
        typeof data.recommended!=='string'||!Object.hasOwn(data.options,data.recommended)) continue;
      const closed=rows.some(other=>trusted(other)&&positive(other.id)&&other.id>row.id&&
        other.body==='OWNER RESOLVED '+row.id&&Number.isFinite(Date.parse(other.created_at))&&
        Date.parse(other.created_at)>updated);
      if(closed) continue;
      const options=optionKeys.sort();
      const expires=new Date(data.expires_at*1000).toISOString().replace('.000Z','Z');
      const prompt='Решение #'+row.id+'\n'+data.question+'\n'+
        options.map(k=>k+': '+data.options[k]).join('\n')+'\nРекомендация: '+data.recommended+
        '\nПоследствия: '+data.consequences+'\nСрок (UTC): '+expires+
        '\nОтветьте кодом варианта, НЕТ, УТОЧНИТЬ или ОТОЗВАТЬ.';
      if(prompt.length>3000) throw new Stop('QUESTION_PROMPT_TOO_LONG_MANUAL_REVIEW');
      active.push({id:row.id,version:Math.floor(updated/1000),
        digest:createHash('sha256').update(row.body,'utf8').digest('hex'),
        prompt,options,expiresAt:data.expires_at});
    }
    if(active.length>1) throw new Stop('MULTIPLE_OPEN_QUESTIONS');
    return active;
  }


  // Read-only independent projection: verify the exact immutable original
  // receipt, its source comment version, and unique App-authored publication.
  async verifyPublishedReceipt(receipt,commentId){
    if(!receipt||!positive(commentId)||!positive(receipt.questionId)||
      !positive(receipt.version)||typeof receipt.digest!=='string'||
      !/^[0-9a-f]{64}$/.test(receipt.digest)||!/^[0-9a-f]{32}$/.test(receipt.correlation||''))
      throw new Stop('RECEIPT_VERIFY_INPUT_INVALID');
    const rows=await this.readIssueComments();
    const source=rows.find(row=>row.id===receipt.questionId);
    if(!source||source.user?.login!==this.ownerLogin||source.user.type!=='User'||
      source.author_association!=='OWNER'||typeof source.body!=='string'||
      createHash('sha256').update(source.body,'utf8').digest('hex')!==receipt.digest||
      Math.floor(Date.parse(source.updated_at)/1000)!==receipt.version)
      throw new Stop('RECEIPT_SOURCE_VERSION_UNVERIFIED');
    const {type,questionId,...payload}=receipt;
    const keys=['correlation','decisionId','digest','epoch','intent','option','outcome','run','updateId','version'];
    if(Object.keys(payload).sort().join(',')!==[...keys].sort().join(','))
      throw new Stop('RECEIPT_VERIFY_SCHEMA_INVALID');
    const expected='OWNER RESPONSE v1\n'+JSON.stringify(Object.fromEntries(keys.map(k=>[k,payload[k]])));
    const matching=rows.filter(row=>typeof row.body==='string'&&
      row.body.startsWith('OWNER RESPONSE v1\n')&&
      row.body.includes('"correlation":"'+receipt.correlation+'"'));
    if(matching.length!==1||matching[0].id!==commentId||
      matching[0].body!==expected||matching[0].user?.id!==this.appBotUserId||
      matching[0].issue_url!==GH+'/repos/'+this.owner+'/'+this.repo+'/issues/'+this.issue)
      throw new Stop('RECEIPT_PUBLICATION_UNVERIFIED');
    return true;
  }

  async appendReceipt(receipt){
    await this.ready();
    const keys=['correlation','decisionId','digest','epoch','intent','option','outcome','run','updateId','version'];
    const outcomes={CHOICE:['SAVED','DUPLICATE','CONFLICT'],REJECT:['REJECTED','CONFLICT'],
      CLARIFY:['CLARIFY','CONFLICT'],REVOKE:['REVOKED']};
    const runKeys=['attempt','runId','sha','workflowId'];
    if(!receipt||Object.keys(receipt).sort().join(',')!==[...keys].sort().join(',')||
      !positive(receipt.decisionId)||!positive(receipt.version)||! /^[0-9a-f]{64}$/.test(receipt.digest)||
      !positive(receipt.epoch)||!Number.isSafeInteger(receipt.updateId)||receipt.updateId<0||
      !/^[0-9a-f]{32}$/.test(receipt.correlation)||!Object.hasOwn(outcomes,receipt.intent)||
      !outcomes[receipt.intent].includes(receipt.outcome)||
      (receipt.intent==='CHOICE'?!/^[A-H]$/.test(receipt.option||''):receipt.option!==null)||
      !receipt.run||typeof receipt.run!=='object'||Array.isArray(receipt.run)||
      Object.keys(receipt.run).sort().join(',')!==[...runKeys].sort().join(',')||
      !positive(receipt.run.attempt)||!positive(receipt.run.runId)||!positive(receipt.run.workflowId)||!sha40(receipt.run.sha))
      throw new Stop('RECEIPT_SCHEMA_INVALID');
    const body='OWNER RESPONSE v1\n'+JSON.stringify(Object.fromEntries(keys.map(k=>[k,receipt[k]])));
    const rows=await this.readIssueComments();
    const marker='"correlation":"'+receipt.correlation+'"';
    const matches=rows.filter(row=>typeof row.body==='string'&&row.body.startsWith('OWNER RESPONSE v1\n')&&row.body.includes(marker));
    if(matches.length>1) throw new Stop('APP_RECEIPT_DUPLICATE_CONFLICT');
    if(matches.length===1) {
      if(matches[0].body!==body||matches[0].user?.id!==this.appBotUserId)
        throw new Stop('APP_RECEIPT_EXISTING_CONFLICT');
      return matches[0].id;
    }
    const created=await this.request('/repos/'+this.owner+'/'+this.repo+'/issues/'+this.issue+'/comments',{
      method:'POST',body:{body}
    });
    if(!positive(created?.id)||created.body!==body||created.user?.id!==this.appBotUserId)
      throw new Stop('APP_RECEIPT_IDENTITY_UNVERIFIED');
    const readback=await this.request('/repos/'+this.owner+'/'+this.repo+'/issues/comments/'+created.id);
    if(readback.id!==created.id||readback.body!==body||readback.user?.id!==this.appBotUserId)
      throw new Stop('APP_RECEIPT_READBACK_UNVERIFIED');
    return created.id;
  }
}
