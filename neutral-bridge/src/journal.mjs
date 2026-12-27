import {Stop} from './protocol.mjs';
import {encryptEvent,decryptEvent,nonceOf,ENVELOPE_LENGTH} from './crypto-journal.mjs';

const GENESIS_MARKER='NEUTRAL BRIDGE STATE GENESIS v1';
const PAGE_SIZE=50,MAX_PAGES=100;
const sha=v=>{if(typeof v!=='string'||!/^[0-9a-f]{40}$/.test(v))throw new Stop('STATE_SHA_INVALID');return v;};
function canonical(v) {
  if(v===null||typeof v!=='object') return JSON.stringify(v);
  if(Array.isArray(v)) return '['+v.map(canonical).join(',')+']';
  return '{'+Object.keys(v).sort().map(k=>JSON.stringify(k)+':'+canonical(v[k])).join(',')+'}';
}
export class EncryptedGitHubJournal {
  constructor({state,genesis,master}) {
    if(!state||!Buffer.isBuffer(master)||master.length!==32) throw new Stop('JOURNAL_CONFIG_INVALID');
    this.state=state;this.genesis=sha(genesis);this.master=master;
  }
  message(envelope) {
    if(typeof envelope!=='string'||envelope.length!==ENVELOPE_LENGTH||!envelope.startsWith('NBR1'))
      throw new Stop('JOURNAL_ENVELOPE_INVALID');
    return 'NBR1\n'+envelope;
  }
  envelope(message) {
    if(typeof message!=='string'||!message.startsWith('NBR1\n')) throw new Stop('JOURNAL_ENVELOPE_INVALID');
    const value=message.slice(5);
    if(value.length!==ENVELOPE_LENGTH) throw new Stop('JOURNAL_ENVELOPE_INVALID');
    return value;
  }
  async read() {
    const ref=await this.state.readRef(),tip=sha(ref.object?.sha);
    if(ref.ref!=='refs/heads/'+this.state.branch||ref.object?.type!=='commit') throw new Stop('STATE_REF_INVALID');
    let expected=tip,tree=null,chain=[],seen=new Set();
    for(let page=1;page<=MAX_PAGES;page++) {
      const rows=await this.state.listCommits(tip,page);
      if(!Array.isArray(rows)||rows.length<1||rows.length>PAGE_SIZE) throw new Stop('STATE_HISTORY_INCOMPLETE');
      for(const row of rows) {
        const commit=sha(row?.sha),data=row?.commit,parents=row?.parents;
        if(!data||!Array.isArray(parents)||commit!==expected||seen.has(commit)) throw new Stop('STATE_CHAIN_INVALID');
        seen.add(commit);
        const currentTree=sha(data.tree?.sha);
        if(tree===null) tree=currentTree;
        if(currentTree!==tree) throw new Stop('STATE_TREE_CHANGED');
        if(commit===this.genesis) {
          if(data.message!==GENESIS_MARKER||parents.length!==0) throw new Stop('STATE_GENESIS_INVALID');
          const latest=await this.state.readRef();
          if(latest.object?.sha!==tip) throw new Stop('STATE_REF_CHANGED');
          const events=[],nonces=new Set(),parent=this.genesis;
          let previous=parent;
          for(const [index,item] of [...chain].reverse().entries()) {
            if(item.parent!==previous) throw new Stop('STATE_PARENT_INVALID');
            const nonce=nonceOf(item.envelope);
            if(nonces.has(nonce)) throw new Stop('STATE_NONCE_REUSED');
            nonces.add(nonce);
            events.push(decryptEvent({master:this.master,genesis:this.genesis,parent:previous,
              sequence:index+1,envelope:item.envelope}));
            previous=item.commit;
          }
          return Object.freeze({tip,tree,events:Object.freeze(events),nonces:Object.freeze([...nonces])});
        }
        if(parents.length!==1||!parents[0]?.sha) throw new Stop('STATE_PARENT_INVALID');
        const parent=sha(parents[0].sha),envelope=this.envelope(data.message);
        chain.push({commit,parent,envelope});expected=parent;
      }
      if(rows.length<PAGE_SIZE) throw new Stop('STATE_GENESIS_MISSING');
    }
    throw new Stop('STATE_HISTORY_LIMIT');
  }
  async append(previous,event) {
    if(!previous||!Array.isArray(previous.events)||!Array.isArray(previous.nonces)) throw new Stop('JOURNAL_SNAPSHOT_INVALID');
    const current=await this.read();
    if(current.tip!==previous.tip||current.tree!==previous.tree||
      canonical(current.events)!==canonical(previous.events)) throw new Stop('JOURNAL_CAS_CONFLICT');
    const sequence=previous.events.length+1;
    const envelope=encryptEvent({master:this.master,genesis:this.genesis,parent:previous.tip,sequence,event});
    const nonce=nonceOf(envelope);
    if(previous.nonces.includes(nonce)) throw new Stop('STATE_NONCE_REUSED');
    const created=await this.state.createCommit({message:this.message(envelope),tree:previous.tree,parent:previous.tip});
    const candidate=sha(created?.sha);
    const before=await this.state.readRef();
    if(before.object?.sha!==previous.tip) throw new Stop('JOURNAL_CAS_CONFLICT');
    await this.state.compareAndSwap(previous.tip,candidate);
    const readback=await this.read();
    if(readback.tip!==candidate||readback.events.length!==sequence||
      canonical(readback.events[sequence-1])!==canonical(event)) throw new Stop('JOURNAL_READBACK_INVALID');
    return readback;
  }
}
