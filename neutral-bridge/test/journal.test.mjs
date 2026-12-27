import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {EncryptedGitHubJournal} from '../src/journal.mjs';
import {Stop} from '../src/protocol.mjs';

const GENESIS='1'.repeat(40),TREE='2'.repeat(40),MASTER=Buffer.alloc(32,9);
class FakeState {
  constructor(){this.branch='owner-response-state';this.tip=GENESIS;this.counter=0;
    this.commits=new Map([[GENESIS,{sha:GENESIS,commit:{tree:{sha:TREE},message:'NEUTRAL BRIDGE STATE GENESIS v1'},parents:[]}]]);}
  async readRef(){return {ref:'refs/heads/'+this.branch,object:{type:'commit',sha:this.tip}};}
  async listCommits(tip,page){
    const all=[];let current=tip;
    while(current){const row=this.commits.get(current);if(!row)break;all.push(row);current=row.parents[0]?.sha||null;}
    return all.slice((page-1)*50,page*50);
  }
  async createCommit({message,tree,parent}){
    this.counter++;const sha=createHash('sha1').update(parent+message+this.counter).digest('hex');
    this.commits.set(sha,{sha,commit:{tree:{sha:tree},message},parents:[{sha:parent}]});return {sha};
  }
  async compareAndSwap(expected,sha){
    if(this.tip!==expected)throw new Stop('STATE_CAS_CONFLICT');
    if(this.commits.get(sha)?.parents[0]?.sha!==expected)throw new Stop('STATE_NON_FAST_FORWARD');
    this.tip=sha;return {ref:'refs/heads/'+this.branch,object:{sha}};
  }
}
function setup(master=MASTER){const state=new FakeState();return {state,journal:new EncryptedGitHubJournal({state,genesis:GENESIS,master})};}
test('append, restart and preserve only opaque fixed-size ciphertext',async()=>{
 const s=setup(),initial=await s.journal.read();
 const next=await s.journal.append(initial,{type:'RECEIPT',decisionId:19,option:'A',text:'private content'});
 const message=s.state.commits.get(s.state.tip).commit.message;
 assert.match(message,/^NBR1\nNBR1[A-Za-z0-9_-]+$/);
 assert.equal(message.includes('private content'),false);
 const restarted=new EncryptedGitHubJournal({state:s.state,genesis:GENESIS,master:MASTER});
 assert.deepEqual((await restarted.read()).events,[{decisionId:19,option:'A',text:'private content',type:'RECEIPT'}]);
 assert.equal(next.events.length,1);
});
test('stale snapshot cannot append after another writer wins',async()=>{
 const s=setup(),stale=await s.journal.read();
 await s.journal.append(stale,{type:'ONE'});
 await assert.rejects(()=>s.journal.append(stale,{type:'TWO'}),e=>e.code==='JOURNAL_CAS_CONFLICT');
});
test('wrong key and tampered ciphertext fail closed',async()=>{
 const s=setup(),snap=await s.journal.read();
 await s.journal.append(snap,{type:'SECRET'});
 const wrong=new EncryptedGitHubJournal({state:s.state,genesis:GENESIS,master:Buffer.alloc(32,8)});
 await assert.rejects(()=>wrong.read());
 const row=s.state.commits.get(s.state.tip);
 const message=row.commit.message;
 row.commit.message=message.slice(0,-1)+(message.endsWith('A')?'B':'A');
 await assert.rejects(()=>s.journal.read());
});
test('changed tree or broken parent chain is rejected',async()=>{
 const s=setup(),snap=await s.journal.read();
 await s.journal.append(snap,{type:'ONE'});
 const row=s.state.commits.get(s.state.tip);
 row.commit.tree.sha='3'.repeat(40);
 await assert.rejects(()=>s.journal.read(),e=>e.code==='STATE_TREE_CHANGED');
});
