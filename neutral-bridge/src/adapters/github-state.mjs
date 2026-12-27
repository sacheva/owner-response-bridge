import {createHash} from 'node:crypto';
import {Stop} from '../protocol.mjs';
const GH='https://api.github.com';
const REQUIRED=new Set(['non_fast_forward','deletion','required_linear_history']);
function canonical(value) {
  if(value===null||typeof value!=='object') return JSON.stringify(value);
  if(Array.isArray(value)) return '['+value.map(canonical).join(',')+']';
  return '{'+Object.keys(value).sort().map(k=>JSON.stringify(k)+':'+canonical(value[k])).join(',')+'}';
}
const fingerprint=ruleset=>{
  const fields=['id','source_type','source','target','enforcement','conditions','rules','updated_at'];
  if(!ruleset||fields.some(k=>!Object.hasOwn(ruleset,k))) throw new Stop('RULESET_EVIDENCE_INCOMPLETE');
  const stable={};
  for(const key of fields) stable[key]=ruleset[key];
  const bytes=canonical(stable);
  return createHash('sha256').update(bytes).digest('hex');
};

export class GitHubStateAdapter {
  constructor({token,owner,repository,repositoryId,branch,rulesetFingerprint,bridgeRepository,privateRepository,fetchImpl=fetch}) {
    if(typeof token!=='string'||!token||!/^[A-Za-z0-9_.-]+$/.test(owner)||
      !/^[A-Za-z0-9_.-]+$/.test(repository)||!Number.isSafeInteger(repositoryId)||repositoryId<1||
      !/^[A-Za-z0-9_.-]+$/.test(branch)||!/^[0-9a-f]{64}$/.test(rulesetFingerprint)||
      !bridgeRepository||!privateRepository||!Number.isSafeInteger(bridgeRepository.id)||bridgeRepository.id<1||
      !Number.isSafeInteger(privateRepository.id)||privateRepository.id<1||
      !/^[A-Za-z0-9_.-]+$/.test(bridgeRepository.owner)||!/^[A-Za-z0-9_.-]+$/.test(bridgeRepository.repository)||
      !/^[A-Za-z0-9_.-]+$/.test(privateRepository.owner)||!/^[A-Za-z0-9_.-]+$/.test(privateRepository.repository)||
      new Set([owner+'/'+repository,bridgeRepository.owner+'/'+bridgeRepository.repository,
        privateRepository.owner+'/'+privateRepository.repository]).size!==3) throw new Stop('STATE_CONFIG_INVALID');
    this.token=token;this.owner=owner;this.repo=repository;this.repositoryId=repositoryId;
    this.branch=branch;this.rulesetFingerprint=rulesetFingerprint;
    this.bridgeRepository=bridgeRepository;this.privateRepository=privateRepository;this.fetch=fetchImpl;
  }
  async raw(url,{method='GET',body}={}) {
    let response;
    try {
      response=await this.fetch(url,{method,headers:{authorization:'Bearer '+this.token,
        accept:'application/vnd.github+json','x-github-api-version':'2022-11-28',
        'content-type':'application/json'},body:body===undefined?undefined:JSON.stringify(body),
        redirect:'error',signal:AbortSignal.timeout(15000)});
    } catch {throw new Stop('STATE_PROVIDER_UNAVAILABLE');}
    return response;
  }
  async call(path,options={}) {
    const root='/repos/'+this.owner+'/'+this.repo;
    if(path!==root&&!path.startsWith(root+'/')) throw new Stop('STATE_ENDPOINT_FORBIDDEN');
    const response=await this.raw(GH+path,options);
    if(!response.ok) throw new Stop('STATE_PROVIDER_HTTP_FAILURE');
    try{return await response.json();}catch{throw new Stop('STATE_PROVIDER_RESPONSE_INVALID');}
  }
  async verifyIsolation() {
    const privateResponse=await this.raw(GH+'/repos/'+this.privateRepository.owner+'/'+this.privateRepository.repository);
    if(privateResponse.status!==404) throw new Stop('STATE_TOKEN_HAS_PRIVATE_REPOSITORY_ACCESS');
    const bridgeResponse=await this.raw(GH+'/repos/'+this.bridgeRepository.owner+'/'+this.bridgeRepository.repository);
    if(bridgeResponse.status!==200) throw new Stop('STATE_BRIDGE_REPOSITORY_UNVERIFIED');
    let bridge;
    try{bridge=await bridgeResponse.json();}catch{throw new Stop('STATE_BRIDGE_REPOSITORY_UNVERIFIED');}
    if(bridge.id!==this.bridgeRepository.id||bridge.full_name!==this.bridgeRepository.owner+'/'+this.bridgeRepository.repository||
      bridge.private!==false||!bridge.permissions||bridge.permissions.push!==false||bridge.permissions.admin!==false||bridge.permissions.maintain!==false||
      bridge.permissions.triage!==false||bridge.permissions.pull!==true)
      throw new Stop('STATE_TOKEN_HAS_BRIDGE_WRITE_ACCESS');
  }
  async verifyRepository() {
    const repo=await this.call('/repos/'+this.owner+'/'+this.repo);
    if(repo.id!==this.repositoryId||repo.full_name!==this.owner+'/'+this.repo||repo.private!==false||
      repo.permissions?.push!==true||repo.permissions?.admin!==false||repo.permissions?.maintain!==false||
      repo.permissions?.triage!==false||repo.permissions?.pull!==true)
      throw new Stop('STATE_REPOSITORY_IDENTITY_INVALID');
    await this.verifyIsolation();
    const effective=await this.call('/repos/'+this.owner+'/'+this.repo+'/rules/branches/'+encodeURIComponent(this.branch));
    if(!Array.isArray(effective)) throw new Stop('STATE_RULES_UNVERIFIED');
    const matching=new Map();
    for(const rule of effective) {
      if(!rule||!REQUIRED.has(rule.type)||rule.ruleset_source_type!=='Repository'||
        rule.ruleset_source!==this.owner+'/'+this.repo||!Number.isSafeInteger(rule.ruleset_id)) continue;
      if(!matching.has(rule.ruleset_id)) matching.set(rule.ruleset_id,new Set());
      matching.get(rule.ruleset_id).add(rule.type);
    }
    let verified=false;
    for(const [id,types] of matching) {
      if(types.size!==REQUIRED.size||[...REQUIRED].some(x=>!types.has(x))) continue;
      const set=await this.call('/repos/'+this.owner+'/'+this.repo+'/rulesets/'+id);
      if(set.id!==id||set.source_type!=='Repository'||set.source!==this.owner+'/'+this.repo||
        set.target!=='branch'||set.enforcement!=='active'||!Array.isArray(set.rules)||
        [...REQUIRED].some(x=>!set.rules.some(r=>r.type===x))||
        (Object.hasOwn(set,'bypass_actors')&&(!Array.isArray(set.bypass_actors)||set.bypass_actors.length!==0))) continue;
      if(fingerprint(set)===this.rulesetFingerprint) verified=true;
    }
    if(!verified) throw new Stop('STATE_RULESET_FINGERPRINT_MISMATCH');
    return true;
  }
  async readRef() {
    await this.verifyRepository();
    return this.call('/repos/'+this.owner+'/'+this.repo+'/git/ref/heads/'+encodeURIComponent(this.branch));
  }
  async listCommits(tip,page) {
    if(!/^[0-9a-f]{40}$/.test(tip)||!Number.isSafeInteger(page)||page<1||page>100)
      throw new Stop('STATE_HISTORY_QUERY_INVALID');
    return this.call('/repos/'+this.owner+'/'+this.repo+'/commits?sha='+tip+'&per_page=50&page='+page);
  }
  async createCommit({message,tree,parent}) {
    if(typeof message!=='string'||!message.startsWith('NBR1\n')||!/^[0-9a-f]{40}$/.test(tree)||
      !/^[0-9a-f]{40}$/.test(parent)) throw new Stop('STATE_COMMIT_INVALID');
    await this.verifyRepository();
    return this.call('/repos/'+this.owner+'/'+this.repo+'/git/commits',{
      method:'POST',body:{message,tree,parents:[parent]}
    });
  }
  async compareAndSwap(expected,sha) {
    if(!/^[0-9a-f]{40}$/.test(expected)||!/^[0-9a-f]{40}$/.test(sha))
      throw new Stop('STATE_CAS_INVALID');
    await this.verifyRepository();
    const current=await this.call('/repos/'+this.owner+'/'+this.repo+'/git/ref/heads/'+encodeURIComponent(this.branch));
    if(current.object?.sha!==expected) throw new Stop('STATE_CAS_CONFLICT');
    const result=await this.call('/repos/'+this.owner+'/'+this.repo+'/git/refs/heads/'+encodeURIComponent(this.branch),{
      method:'PATCH',body:{sha,force:false}
    });
    if(result.ref!=='refs/heads/'+this.branch||result.object?.sha!==sha) throw new Stop('STATE_CAS_UNVERIFIED');
    return result;
  }
}
