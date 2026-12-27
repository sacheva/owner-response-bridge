import test from 'node:test';
import assert from 'node:assert/strict';
import {encryptEvent,decryptEvent,nonceOf,ENVELOPE_LENGTH} from '../src/crypto-journal.mjs';
const master=Buffer.alloc(32,7),genesis='1'.repeat(40),parent='2'.repeat(40);
const args={master,genesis,parent,sequence:1,event:{kind:'CHOICE',option:'A',id:9}};
test('fixed-size ciphertext hides payload and roundtrips',()=>{
 const envelope=encryptEvent(args);assert.equal(envelope.length,ENVELOPE_LENGTH);
 assert.equal(envelope.includes('CHOICE'),false);assert.deepEqual(decryptEvent({...args,envelope}),args.event);
});
test('random nonces are distinct',()=>{
 const values=new Set(Array.from({length:512},()=>nonceOf(encryptEvent(args))));
 assert.equal(values.size,512);
});
test('wrong key, AAD and tampering are rejected',()=>{
 const envelope=encryptEvent(args);
 assert.throws(()=>decryptEvent({...args,master:Buffer.alloc(32,8),envelope}));
 assert.throws(()=>decryptEvent({...args,parent:'3'.repeat(40),envelope}));
 assert.throws(()=>decryptEvent({...args,sequence:2,envelope}));
 assert.throws(()=>decryptEvent({...args,envelope:envelope.slice(0,-1)+(envelope.at(-1)==='A'?'B':'A')}));
});
test('truncation and oversized envelope are rejected',()=>{
 const envelope=encryptEvent(args);
 assert.throws(()=>decryptEvent({...args,envelope:envelope.slice(0,-1)}));
 assert.throws(()=>decryptEvent({...args,envelope:envelope+'A'}));
});
