import {Stop} from '../protocol.mjs';

export class TelegramAdapter {
  constructor({token,identity,fetchImpl=fetch}) {
    if(typeof token!=='string'||!/^[0-9]{1,19}:[A-Za-z0-9_-]{1,128}$/.test(token))
      throw new Stop('TELEGRAM_CREDENTIAL_INVALID');
    this.token=token;this.identity=identity;this.fetch=fetchImpl;this.ready=false;
  }
  async call(method,body={}) {
    if(!['getMe','getChat','getWebhookInfo','getUpdates','sendMessage'].includes(method))
      throw new Stop('TELEGRAM_METHOD_FORBIDDEN');
    let response;
    try {
      response=await this.fetch('https://api.telegram.org/bot'+this.token+'/'+method,{
        method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body),
        redirect:'error',signal:AbortSignal.timeout(15000)
      });
    } catch (error) {
      // Fixed method/class codes only. Raw errors, URLs and HTTP bodies may
      // contain the bot credential and are never attached or logged.
      const tag={getMe:'GETME',getChat:'GETCHAT',getWebhookInfo:'GETWEBHOOKINFO'}[method];
      if(tag) {
        const kind=error?.name==='AbortError'||error?.name==='TimeoutError'?'TIMEOUT':'NETWORK';
        throw new Stop('TELEGRAM_PREFLIGHT_'+tag+'_'+kind);
      }
      throw new Stop('TELEGRAM_UNAVAILABLE');
    }
    const tag={getMe:'GETME',getChat:'GETCHAT',getWebhookInfo:'GETWEBHOOKINFO'}[method];
    if(!response.ok) throw new Stop(tag?'TELEGRAM_PREFLIGHT_'+tag+'_HTTP':'TELEGRAM_HTTP_FAILURE');
    let payload;
    try { payload=await response.json(); }
    catch { throw new Stop(tag?'TELEGRAM_PREFLIGHT_'+tag+'_RESPONSE':'TELEGRAM_RESPONSE_INVALID'); }
    if(payload?.ok!==true||!Object.hasOwn(payload,'result'))
      throw new Stop(tag?'TELEGRAM_PREFLIGHT_'+tag+'_RESPONSE':'TELEGRAM_RESPONSE_INVALID');
    return payload.result;
  }
  async preflight() {
    this.ready=false;
    const [bot,chat,hook]=await Promise.all([
      this.call('getMe'),this.call('getChat',{chat_id:this.identity.privateChatId}),this.call('getWebhookInfo')
    ]);
    if(bot.id!==this.identity.botId||bot.is_bot!==true||chat.id!==this.identity.privateChatId||
      chat.type!=='private'||hook.url!=='') throw new Stop('TELEGRAM_IDENTITY_OR_WEBHOOK_INVALID');
    this.ready=true;return true;
  }
  requireReady(){if(!this.ready) throw new Stop('TELEGRAM_PREFLIGHT_REQUIRED');}
  async getMe(){this.requireReady();return this.call('getMe');}
  async getChat(id){this.requireReady();return this.call('getChat',{chat_id:id});}
  async getWebhookInfo(){this.requireReady();return this.call('getWebhookInfo');}
  async getUpdates(offset){
    this.requireReady();
    if(!Number.isSafeInteger(offset)||offset<0) throw new Stop('CURSOR_INVALID');
    const hook=await this.call('getWebhookInfo');
    if(hook.url!=='') throw new Stop('WEBHOOK_PRESENT');
    const rows=await this.call('getUpdates',{offset,limit:100,timeout:5,allowed_updates:['message']});
    if(!Array.isArray(rows)||rows.length>100) throw new Stop('UPDATE_BATCH_INVALID');
    return rows;
  }
  async sendMessage(chatId,text,{forceReply=false}={}) {
    this.requireReady();
    if(chatId!==this.identity.privateChatId||typeof text!=='string'||text.length<1||text.length>3000)
      throw new Stop('MESSAGE_INVALID');
    const body={chat_id:chatId,text,link_preview_options:{is_disabled:true}};
    if(forceReply) body.reply_markup={force_reply:true};
    const result=await this.call('sendMessage',body);
    if(result?.chat?.id!==chatId||result.chat?.type!=='private'||result.from?.id!==this.identity.botId||result.from?.is_bot!==true||result.text!==text)
      throw new Stop('SEND_RESULT_UNVERIFIED');
    return result;
  }
}
