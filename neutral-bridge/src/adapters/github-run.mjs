import {createHash} from 'node:crypto';
import {Stop} from '../protocol.mjs';

const GH='https://api.github.com';
const positive=v=>Number.isSafeInteger(v)&&v>0;
const REQUIRED_MAIN_RULES=new Set(['pull_request','non_fast_forward','deletion']);

function canonical(value){
  if(value===null||typeof value!=='object') return JSON.stringify(value);
  if(Array.isArray(value)) return '['+value.map(canonical).join(',')+']';
  return '{'+Object.keys(value).sort().map(k=>JSON.stringify(k)+':'+canonical(value[k])).join(',')+'}';
}
function fingerprint(ruleset){
  const keys=['id','source_type','source','target','enforcement','conditions','rules','updated_at'];
  if(!ruleset||keys.some(k=>!(k in ruleset))||!Array.isArray(ruleset.rules)||
    !ruleset.conditions||typeof ruleset.updated_at!=='string') throw new Stop('BRIDGE_RULESET_EVIDENCE_INVALID');
  const body={};for(const key of keys)body[key]=ruleset[key];
  return createHash('sha256').update(canonical(body)).digest('hex');
}

export class GitHubRunVerifier {
  constructor({token,owner,repository,repositoryId,workflowId,workflowPath,mainRulesetFingerprint,fetchImpl=fetch}) {
    if(typeof token!=='string'||!token||!/^[A-Za-z0-9_.-]+$/.test(owner)||
      !/^[A-Za-z0-9_.-]+$/.test(repository)||!positive(repositoryId)||!positive(workflowId)||
      typeof workflowPath!=='string'||!/^\.github\/workflows\/[A-Za-z0-9_.-]+\.yml$/.test(workflowPath)||
      !/^[0-9a-f]{64}$/.test(mainRulesetFingerprint||'')) throw new Stop('RUN_VERIFIER_CONFIG_INVALID');
    this.token=token;this.owner=owner;this.repo=repository;this.repositoryId=repositoryId;
    this.workflowId=workflowId;this.workflowPath=workflowPath;
    this.mainRulesetFingerprint=mainRulesetFingerprint;this.fetch=fetchImpl;
  }
  async get(path){
    if(typeof path!=='string'||!path.startsWith('/')||path.startsWith('//')) throw new Stop('RUN_ENDPOINT_INVALID');
    let response;
    try{response=await this.fetch(GH+'/repos/'+this.owner+'/'+this.repo+path,{headers:{
      authorization:'Bearer '+this.token,accept:'application/vnd.github+json',
      'x-github-api-version':'2022-11-28'},redirect:'error',signal:AbortSignal.timeout(15000)});}
    catch{throw new Stop('RUN_METADATA_UNAVAILABLE');}
    if(!response.ok) throw new Stop('RUN_METADATA_UNAVAILABLE');
    try{return await response.json();}catch{throw new Stop('RUN_METADATA_INVALID');}
  }
  async verifyProtection(){
    const effective=await this.get('/rules/branches/main');
    if(!Array.isArray(effective)) throw new Stop('BRIDGE_PROTECTION_UNVERIFIED');
    const groups=new Map();
    for(const rule of effective){
      if(!rule||!REQUIRED_MAIN_RULES.has(rule.type)||!positive(rule.ruleset_id)||
        rule.ruleset_source_type!=='Repository'||rule.ruleset_source!==this.owner+'/'+this.repo) continue;
      if(!groups.has(rule.ruleset_id)) groups.set(rule.ruleset_id,new Set());
      groups.get(rule.ruleset_id).add(rule.type);
    }
    for(const [id,kinds] of groups){
      if(kinds.size!==REQUIRED_MAIN_RULES.size||[...REQUIRED_MAIN_RULES].some(x=>!kinds.has(x))) continue;
      const rs=await this.get('/rulesets/'+id);
      if(!rs||rs.id!==id||rs.enforcement!=='active'||rs.target!=='branch'||
        rs.source_type!=='Repository'||rs.source!==this.owner+'/'+this.repo||
        ('bypass_actors' in rs&&(!Array.isArray(rs.bypass_actors)||rs.bypass_actors.length!==0))) continue;
      if(fingerprint(rs)===this.mainRulesetFingerprint) return true;
    }
    throw new Stop('BRIDGE_PROTECTION_UNVERIFIED');
  }
  async verify(run){
    if(!run||!positive(run.runId)||!positive(run.attempt)||run.workflowId!==this.workflowId||
      typeof run.sha!=='string'||!/^[0-9a-f]{40}$/.test(run.sha)) throw new Stop('RUN_PROOF_INVALID');
    const data=await this.get('/actions/runs/'+run.runId+'/attempts/'+run.attempt);
    if(data.id!==run.runId||data.run_attempt!==run.attempt||data.workflow_id!==this.workflowId||
      data.status!=='completed'||data.conclusion!=='success'||data.head_branch!=='main'||
      data.head_sha!==run.sha||![this.workflowPath,this.workflowPath+'@refs/heads/main'].includes(data.path)||
      !['schedule','workflow_dispatch'].includes(data.event)||
      data.repository?.id!==this.repositoryId||data.head_repository?.id!==this.repositoryId||
      data.repository?.full_name!==this.owner+'/'+this.repo||
      data.head_repository?.full_name!==this.owner+'/'+this.repo) throw new Stop('RUN_PROOF_NOT_SUCCESSFUL');
    const branch=await this.get('/branches/main'),main=branch.commit?.sha;
    if(typeof main!=='string'||!/^[0-9a-f]{40}$/.test(main)) throw new Stop('MAIN_REVISION_UNVERIFIED');
    if(main!==run.sha){
      const comparison=await this.get('/compare/'+run.sha+'...'+main);
      if(!['ahead','identical'].includes(comparison.status)||comparison.merge_base_commit?.sha!==run.sha)
        throw new Stop('RUN_NOT_MAIN_ANCESTOR');
    }
    return true;
  }
}
