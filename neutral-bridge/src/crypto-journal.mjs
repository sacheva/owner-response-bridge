import {createCipheriv,createDecipheriv,randomBytes,hkdfSync} from 'node:crypto';
import {Stop} from './protocol.mjs';
const VERSION='NBR1',NONCE=12,PLAIN=4096,TAG=16,RAW=NONCE+PLAIN+TAG;
export const ENVELOPE_LENGTH=VERSION.length+Math.ceil(RAW*4/3);
function canonical(v) {
  if(v===null||typeof v==='string'||typeof v==='boolean') return JSON.stringify(v);
  if(typeof v==='number'&&Number.isSafeInteger(v)) return JSON.stringify(v);
  if(Array.isArray(v)) return '['+v.map(canonical).join(',')+']';
  if(typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype)
    return '{'+Object.keys(v).sort().map(k=>JSON.stringify(k)+':'+canonical(v[k])).join(',')+'}';
  throw new Stop('EVENT_NOT_CANONICAL');
}
function keyFor(master,genesis) {
  if(!Buffer.isBuffer(master)||master.length!==32||!/^[0-9a-f]{40}$/.test(genesis)) throw new Stop('KEY_CONTEXT_INVALID');
  return Buffer.from(hkdfSync('sha256',master,Buffer.from(genesis,'hex'),Buffer.from('neutral-bridge-state/aes-256-gcm/v1'),32));
}
function aad(genesis,parent,sequence) {
  if(!/^[0-9a-f]{40}$/.test(genesis)||!/^[0-9a-f]{40}$/.test(parent)||!Number.isSafeInteger(sequence)||sequence<1)
    throw new Stop('AAD_INVALID');
  return Buffer.from(VERSION+'\n'+genesis+'\n'+parent+'\n'+sequence);
}
export function encryptEvent({master,genesis,parent,sequence,event}) {
  const body=Buffer.from(canonical(event),'utf8');
  if(body.length<2||body.length>PLAIN-4) throw new Stop('EVENT_TOO_LARGE');
  const padded=randomBytes(PLAIN);padded.writeUInt32BE(body.length);body.copy(padded,4);
  const nonce=randomBytes(NONCE),cipher=createCipheriv('aes-256-gcm',keyFor(master,genesis),nonce,{authTagLength:TAG});
  cipher.setAAD(aad(genesis,parent,sequence));
  const ciphertext=Buffer.concat([cipher.update(padded),cipher.final()]);
  return VERSION+Buffer.concat([nonce,ciphertext,cipher.getAuthTag()]).toString('base64url');
}
export function decryptEvent({master,genesis,parent,sequence,envelope}) {
  if(typeof envelope!=='string'||envelope.length!==ENVELOPE_LENGTH||!envelope.startsWith(VERSION)||
    !/^[A-Za-z0-9_-]+$/.test(envelope.slice(4))) throw new Stop('ENVELOPE_INVALID');
  const encoded=envelope.slice(4),raw=Buffer.from(encoded,'base64url');
  if(raw.length!==RAW||raw.toString('base64url')!==encoded) throw new Stop('ENVELOPE_INVALID');
  const nonce=raw.subarray(0,NONCE),ciphertext=raw.subarray(NONCE,NONCE+PLAIN),tag=raw.subarray(NONCE+PLAIN);
  const decipher=createDecipheriv('aes-256-gcm',keyFor(master,genesis),nonce,{authTagLength:TAG});
  decipher.setAAD(aad(genesis,parent,sequence));decipher.setAuthTag(tag);
  const padded=Buffer.concat([decipher.update(ciphertext),decipher.final()]);
  const size=padded.readUInt32BE(0);
  if(size<2||size>PLAIN-4) throw new Stop('PLAINTEXT_INVALID');
  const rawText=new TextDecoder('utf-8',{fatal:true}).decode(padded.subarray(4,4+size)),value=JSON.parse(rawText);
  if(canonical(value)!==rawText||!value||Array.isArray(value)||typeof value!=='object') throw new Stop('EVENT_NOT_CANONICAL');
  return value;
}
export function nonceOf(envelope) {
  if(typeof envelope!=='string'||envelope.length!==ENVELOPE_LENGTH||!envelope.startsWith(VERSION)) throw new Stop('ENVELOPE_INVALID');
  const raw=Buffer.from(envelope.slice(4),'base64url');
  if(raw.length!==RAW||raw.toString('base64url')!==envelope.slice(4)) throw new Stop('ENVELOPE_INVALID');
  return raw.subarray(0,NONCE).toString('hex');
}
