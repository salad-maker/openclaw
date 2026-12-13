import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { makeBridge } from '../worker/index.js';
import { deliverTelegramEvent, hasTelegramEventSubscription } from '../worker/doorbell.js';

const GROUP_CHAT_ID = -1001234567890;
const DOT_BOT_ID = 123;
const DOT_BOT_USERNAME = 'DotFixtureBot';
const PEER_BOT_ID = 4567;
const PEER_BOT_USERNAME = 'PeerFixtureBot';

const db = new DatabaseSync(':memory:');
const migrations = new URL('../drizzle/', import.meta.url);
for (const filename of readdirSync(migrations).filter((name) => name.endsWith('.sql')).sort()) {
  db.exec(readFileSync(new URL(filename, migrations), 'utf8'));
}
const DOORBELL_DB = {
  prepare(sql) {
    const statement = db.prepare(sql);
    const bind = (...args) => ({
      run: async () => ({ meta: statement.run(...args) }),
      all: async () => ({ results: statement.all(...args) }),
      first: async () => statement.get(...args) ?? null,
    });
    return { ...bind(), bind };
  },
  async batch(statements) {
    db.exec('BEGIN');
    try {
      const results=[];
      for (const statement of statements) results.push(await statement.run());
      db.exec('COMMIT');
      return results;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  },
};
const key=Buffer.alloc(32,47);
const rotatedKey=Buffer.alloc(32,59);
const connectorCallback='https://connectors.api.openai.com/webhook/mcp-events/synthetic-test';
const calls=[];
const deliveries=[];
let signingKeys=[key];
let acceptedChallenge=true;
let deliveryStatus=202;
let groupPrivacyOn=true;
let incoming=[];
let nextSentMessageId=900;
let holdPoll;
let holdSend;
const telegramPolls=[];
const telegramReplies=[];
const fetcher=async (url,init)=>{
  assert.equal(init.redirect,'manual');
  if(url.startsWith('https://api.telegram.org/')) {
    calls.push('telegram');
    if(url.endsWith('/getMe')) return Response.json({ok:true,result:{id:DOT_BOT_ID,is_bot:true,username:DOT_BOT_USERNAME,can_read_all_group_messages:!groupPrivacyOn}});
    if (url.endsWith('/getChatMember')) {
      const { chat_id, user_id } = JSON.parse(init.body);
      assert.equal(chat_id, String(GROUP_CHAT_ID));
      assert.equal(user_id, DOT_BOT_ID);
      return Response.json({ ok: true, result: { status: 'member' } });
    }
    if(url.endsWith('/getUpdates')) {
      const request=JSON.parse(init.body);
      telegramPolls.push(request);
      if (holdPoll) await holdPoll(request);
      return Response.json({ok:true,result:incoming.filter(update=>update.update_id>=(request.offset??0))});
    }
    if(url.endsWith('/sendMessage')) {
      const request=JSON.parse(init.body);
      telegramReplies.push(request);
      if (holdSend) await holdSend();
      return Response.json({ok:true,result:{
        chat:{id:GROUP_CHAT_ID},from:{id:DOT_BOT_ID},message_id:nextSentMessageId++,date:Math.floor(Date.now()/1000),
        ...(request.reply_parameters ? {reply_to_message:{message_id:request.reply_parameters.message_id}} : {}),
      }});
    }
    throw Error('unexpected Telegram call');
  }
  assert([connectorCallback,connectorCallback+'-alt'].includes(url));
  const h=init.headers;
  const sendSignatures=signingKeys.map(signingKey=>'v1,'+createHmac('sha256',signingKey)
    .update(h['webhook-id']+'.'+h['webhook-timestamp']+'.'+init.body).digest('base64'));
  assert.deepEqual(h['webhook-signature'].split(' '),sendSignatures);
  assert.match(h['X-MCP-Subscription-Id'],/^sub_/);
  const p=JSON.parse(init.body);
  calls.push(p.type??p.name);
  if (p.type==='verification') return Response.json({challenge:acceptedChallenge?p.challenge:'wrong'});
  assert.equal(h['webhook-id'],p.eventId);
  deliveries.push(p);
  return new Response(null,{status:deliveryStatus});
};
const bridge=makeBridge(fetcher);
const relaySecret='fake-relay-credential-for-unit-tests-only';
const env = {
  DOORBELL_DB,
  BRIDGE_OWNER_EMAIL: 'owner@example.test',
  TELEGRAM_BOT_TOKEN: '123456:' + 'a'.repeat(24),
  TELEGRAM_RELAY_SECRET: relaySecret,
  TELEGRAM_GROUP_CHAT_ID: String(GROUP_CHAT_ID),
  TELEGRAM_BOT_USERNAME: DOT_BOT_USERNAME,
  TELEGRAM_PEER_BOT_ID: String(PEER_BOT_ID),
  TELEGRAM_PEER_BOT_USERNAME: PEER_BOT_USERNAME,
};
const rpc = async (method, params, owner = true, settings = env) => {
  const headers = { 'content-type': 'application/json' };
  if (owner) {
    headers['oai-authenticated-user-email'] = env.BRIDGE_OWNER_EMAIL;
    headers['oai-authenticated-user-id'] = 'owner-test';
  }
  const response = await bridge.fetch(new Request('https://bridge.example/mcp', {
    method: 'POST',
    headers,
    body: JSON.stringify({ jsonrpc: '2.0', method, params, id: 1 }),
  }), settings);
  return response.json();
};
const relay = (secret, settings = env) => bridge.fetch(new Request('https://bridge.example/internal/telegram-poll', {
  method: 'POST',
  headers: { authorization: 'Bearer ' + secret },
}), settings);
const result = (response) => JSON.parse(response.result.content[0].text);
const toolCall = (name, args = {}, owner = true) =>
  rpc('tools/call', { name, arguments: args }, owner).then(result);
const p={name:'dot.doorbell_probe',arguments:{},delivery:{mode:'webhook',url:connectorCallback,secret:'whsec_'+key.toString('base64')}};
assert.deepEqual((await rpc('server/discover')).result.capabilities.events,{});
assert.equal((await rpc('events/list')).result.events[0].name,p.name);
const live={...p,name:'dot.telegram_message',ttlMs:120000};
assert.equal((await rpc('events/list')).result.events[1].name,live.name);
assert.equal((await rpc('events/subscribe',p,false)).error.code,-32604);
const invalidCallbacks = [
  connectorCallback.replace('https:', 'http:'),
  connectorCallback.replace('://', '://user@'),
  connectorCallback.replace('openai.com/', 'openai.com:444/'),
  'https://127.0.0.1/test',
  'https://connectors.api.openai.com.evil.test/webhook/mcp-events/test',
];
for (const url of invalidCallbacks) {
  assert.equal((await rpc('events/subscribe',{...p,delivery:{...p.delivery,url}})).error.code,-32602);
}
assert.deepEqual(calls,[]);
assert.match((await rpc('events/subscribe',p)).result.id,/^sub_/);
const tool={name:'ring_dot_test_doorbell',arguments:{}};
const sends=await Promise.all([rpc('tools/call',tool),rpc('tools/call',tool)]);
assert.equal(sends.map(result).filter(x=>x.status==='transport_accepted').length,1);
assert.deepEqual(calls,['verification',p.name]);
assert.equal(db.prepare('SELECT secret,fired FROM doorbell_probe_subscriptions').get().secret,'');
assert.equal((await rpc('events/unsubscribe',p)).error,undefined);
assert.equal(result(await rpc('tools/call',tool)).status,'no_unused_active_subscription');

const telegramDelivery={db:DOORBELL_DB,fetcher,updateId:450,messageId:80,receivedAt:Math.floor(Date.now()/1000)};
assert.deepEqual(await deliverTelegramEvent(telegramDelivery),{status:'inactive'});
assert.equal((await rpc('events/subscribe',live,false)).error.code,-32604);
assert.equal((await rpc('events/subscribe',{...live,ttlMs:-1})).error.code,-32602);
acceptedChallenge=false;
assert.equal((await rpc('events/subscribe',live)).error.code,-32015);
acceptedChallenge=true;
assert.equal(await hasTelegramEventSubscription(DOORBELL_DB),false);
const liveSubscription=(await rpc('events/subscribe',live)).result;
assert.match(liveSubscription.id,/^sub_/);
assert.equal(liveSubscription.cursor,null);
assert(Math.abs(Date.parse(liveSubscription.refreshBefore)-Date.now()-120000)<2000);
assert.equal(await hasTelegramEventSubscription(DOORBELL_DB),true);
const numberOfCalls=calls.length;
const refreshed=(await rpc('events/subscribe',live)).result;
assert.equal(refreshed.id,liveSubscription.id);
assert.equal(calls.length,numberOfCalls);

const alternate={...live,delivery:{...live.delivery,url:connectorCallback+'-alt'}};
assert.match((await rpc('events/subscribe',alternate)).result.id,/^sub_/);
assert.equal(await hasTelegramEventSubscription(DOORBELL_DB),false);
assert.deepEqual(await deliverTelegramEvent(telegramDelivery),{status:'inactive'});
assert.equal((await rpc('events/unsubscribe',alternate)).error,undefined);
const rotated={...live,delivery:{...live.delivery,secret:'whsec_'+rotatedKey.toString('base64')}};
signingKeys=[rotatedKey];
assert.equal((await rpc('events/subscribe',rotated)).result.id,liveSubscription.id);
signingKeys=[rotatedKey,key];
deliveryStatus=503;
assert.deepEqual(await deliverTelegramEvent(telegramDelivery),{status:'retry',http_status:503});
deliveryStatus=200;
assert.deepEqual(await deliverTelegramEvent(telegramDelivery),{status:'accepted',http_status:200});
assert.deepEqual(deliveries.at(-1),deliveries.at(-2));
assert.deepEqual(deliveries.at(-1).data,{message_id:80,update_id:450});
assert.equal(deliveries.at(-1).name,live.name);
assert.equal(deliveries.at(-1).timestamp,new Date(telegramDelivery.receivedAt*1000).toISOString());
deliveryStatus=413;
assert.deepEqual(await deliverTelegramEvent({...telegramDelivery,messageId:81}),{status:'permanent',http_status:413});
assert.equal(await hasTelegramEventSubscription(DOORBELL_DB),true);
deliveryStatus=410;
assert.deepEqual(await deliverTelegramEvent({...telegramDelivery,messageId:82}),{status:'permanent',http_status:410});
assert.equal(await hasTelegramEventSubscription(DOORBELL_DB),false);
assert.equal((await rpc('events/unsubscribe',live)).error,undefined);

const invalidGroupSettings = { ...env, TELEGRAM_GROUP_CHAT_ID: '1001234567890' };
const countBeforeConfigurationChecks = calls.length;
assert.equal(result(await rpc('tools/call', {
  name: 'post_to_telegram_group', arguments: { text: 'Blocked until configured.' },
}, true, invalidGroupSettings)).status, 'telegram_settings_invalid');
assert.equal((await relay(relaySecret, invalidGroupSettings)).status, 503);
assert.equal((await toolCall('post_to_telegram_group', { text: 'Unauthorized.' }, false)).status,
  'owner_identity_required');
assert.equal(calls.length, countBeforeConfigurationChecks);

// The owner timer can keep reading addressed human messages if the relay is idle.
assert.equal(result(await rpc('tools/call',{name:'dot_telegram_status'})).status,'bot_verified');
assert.equal(result(await rpc('tools/call',{name:'read_addressed_telegram_messages',arguments:{next_offset:10}})).next_offset,10);
assert.equal((await relay('incorrect-token')).status,403);
assert.equal((await (await relay(relaySecret)).json()).status,'waiting_for_subscription');
signingKeys=[key];
deliveryStatus=200;
assert.match((await rpc('events/subscribe',live)).result.id,/^sub_/);
const human={message_id:41,chat:{id:GROUP_CHAT_ID},date:Math.floor(Date.now()/1000),from:{is_bot:false},text:'/ask@DotFixtureBot Mock private message.'};
incoming=[
  {update_id:41,message:{...human,message_id:44,text:'Ordinary group conversation'}},
  {update_id:42,message:{...human,message_id:45,chat:{id:-123}}},
  {update_id:43,message:human},
  {update_id:44,message:{...human,message_id:46,from:{is_bot:true}}},
];
const pollEntered=Promise.withResolvers(), allowPoll=Promise.withResolvers();
holdPoll=request=>{
  assert.equal(request.timeout,15);
  pollEntered.resolve();
  return allowPoll.promise;
};
const pollCount=telegramPolls.length;
const arrival=relay(relaySecret);
await pollEntered.promise;
assert.equal((await toolCall('read_addressed_telegram_messages',{next_offset:10})).status,'ok');
assert.equal(telegramPolls.length,pollCount+1);
allowPoll.resolve();
assert.equal((await (await arrival).json()).status,'ok');
holdPoll=undefined;
const reference={update_id:43,message_id:41};
assert.deepEqual(deliveries.at(-1).data,reference);
assert.equal(db.prepare("SELECT next_offset FROM telegram_ingress_state").get().next_offset,45);
assert.equal(db.prepare("SELECT count(*) AS count FROM telegram_ingress_inbox WHERE kind='human'").get().count,1);
assert.equal((await toolCall('read_telegram_event_message',reference,false)).status,'owner_identity_required');
assert.equal((await toolCall('read_telegram_event_message',reference)).text,'Mock private message.');
assert.equal((await toolCall('read_telegram_event_message',{...reference,message_id:45})).status,'event_message_unavailable');

const sendEntered=Promise.withResolvers(), allowSend=Promise.withResolvers();
holdSend=()=>{sendEntered.resolve(); return allowSend.promise;};
const eventReply=toolCall('reply_to_telegram_event_message',{...reference,text:'Mock Dot reply.'});
await sendEntered.promise;
assert.equal((await toolCall('post_to_telegram_group',{reply_to_message_id:41,text:'Duplicate timer reply.'})).status,'reply_already_claimed');
allowSend.resolve();
assert.equal((await eventReply).status,'posted');
assert.equal(telegramReplies.length,1);
assert.equal(telegramReplies[0].reply_parameters.message_id,41);
assert.equal(db.prepare("SELECT reply_source FROM telegram_ingress_inbox WHERE update_id=43").get().reply_source,'event');
assert.deepEqual((await toolCall('read_addressed_telegram_messages',{next_offset:10})).questions,[]);
assert.equal((await toolCall('read_telegram_event_message',reference)).status,'already_handled');
holdSend=undefined;
const beforeFallback=deliveries.length;
assert.equal((await rpc('events/unsubscribe',live)).error,undefined);
incoming=[{update_id:45,message:{...human,message_id:50,text:'A fallback reply',reply_to_message:{from:{id:DOT_BOT_ID},text:'Prior reply'}}}];
assert.equal((await toolCall('read_addressed_telegram_messages',{next_offset:45})).questions[0].id,50);
assert.equal((await toolCall('post_to_telegram_group',{reply_to_message_id:50,text:'Fallback answer.'})).status,'posted');
assert.equal(deliveries.length,beforeFallback);
assert.equal(telegramReplies.length,2);

groupPrivacyOn=false;
assert.equal((await toolCall('dot_telegram_status')).privacy_mode,'off');
assert.match((await rpc('events/subscribe',live)).result.id,/^sub_/);
const beforeMention=deliveries.length;
incoming=[
  {update_id:46,message:{...human,message_id:51,text:'Unaddressed group text'}},
  {update_id:47,message:{...human,message_id:52,text:'@DotFixtureBotExtra Wrong bot'}},
  {update_id:48,message:{...human,message_id:53,text:'@DotFixtureBot: Arrival test synthetic-mention'}},
  {update_id:49,message:{...human,message_id:54,text:'@DotFixtureBot Other chat',chat:{id:-123}}},
  {update_id:50,message:{...human,message_id:55,text:'/ask@OtherBot @DotFixtureBot'}},
];
assert.equal((await (await relay(relaySecret)).json()).status,'ok');
assert.equal(deliveries.length,beforeMention+1);
assert.deepEqual(deliveries.at(-1).data,{update_id:48,message_id:53});
const privacyOffFallback=await toolCall('read_addressed_telegram_messages',{next_offset:46});
assert.equal(privacyOffFallback.privacy_mode,false);
assert.deepEqual(privacyOffFallback.questions,[{id:53,update_id:48,text:'Arrival test synthetic-mention'}]);
assert.deepEqual(db.prepare('SELECT message_id FROM telegram_ingress_inbox WHERE message_id>=51').all().map(row=>row.message_id),[53]);

const exchangeEvent={...live,name:'dot.peer_reply'};
assert((await rpc('events/list')).result.events.some(event=>event.name===exchangeEvent.name));
assert.match((await rpc('events/subscribe',exchangeEvent)).result.id,/^sub_/);
assert.equal(await hasTelegramEventSubscription(DOORBELL_DB),true);
assert.equal(await hasTelegramEventSubscription(DOORBELL_DB,exchangeEvent.name),true);
const seed=await toolCall('post_to_telegram_group',{text:'/intakeprobe@PeerFixtureBot Discuss sample mascot names.'});
assert.equal(seed.peer_exchange_armed,true);
const makePeerReply=(updateId,messageId,parentId,options={})=>({
  update_id:updateId,
  message:{chat:{id:GROUP_CHAT_ID},date:Math.floor(Date.now()/1000),message_id:messageId,
    from:{id:PEER_BOT_ID,is_bot:true,username:PEER_BOT_USERNAME},text:'A private exchange turn.',
    reply_to_message:{message_id:parentId,from:{id:DOT_BOT_ID,is_bot:true}},...options},
});
const beforeInvalidPeer=deliveries.length;
incoming=[
  makePeerReply(51,60,seed.message_id,{chat:{id:-123}}),
  makePeerReply(52,61,seed.message_id,{from:{id:99,is_bot:true,username:PEER_BOT_USERNAME}}),
  makePeerReply(53,62,seed.message_id,{reply_to_message:undefined}),
  makePeerReply(54,63,seed.message_id,{forward_origin:{type:'user'}}),
  makePeerReply(55,64,12345),
];
assert.equal((await (await relay(relaySecret)).json()).status,'ok');
assert.equal(deliveries.length,beforeInvalidPeer);

// Two peer messages claiming the same reply edge produce just one event per turn.
let parent=seed.message_id;
for (let i=0;i<3;i++) {
  const ids={update_id:56+i*2,message_id:70+i*2};
  incoming=[makePeerReply(ids.update_id,ids.message_id,parent),makePeerReply(ids.update_id+1,ids.message_id+1,parent)];
  const previous=deliveries.length;
  assert.equal((await (await relay(relaySecret)).json()).status,'ok');
  assert.equal(deliveries.length,previous+1);
  assert.equal(deliveries.at(-1).name,exchangeEvent.name);
  assert.deepEqual(deliveries.at(-1).data,ids);
  assert(!JSON.stringify(deliveries.at(-1)).includes('A private exchange turn.'));
  const turn=await toolCall('read_peer_exchange_reply',ids);
  assert.equal(turn.replies_remaining,3-i);
  assert.equal(turn.final_reply,i===2);
  assert.equal((await toolCall('read_peer_exchange_reply',{update_id:ids.update_id+1,message_id:ids.message_id+1})).status,'event_message_unavailable');
  const beforeReplies=telegramReplies.length;
  const response=await toolCall('reply_to_peer_exchange',{...ids,text:'Mock bounded reply.'});
  assert.equal(response.status,'posted');
  assert.equal(response.reply_to_message_id,ids.message_id);
  const replay=await toolCall('reply_to_peer_exchange',{...ids,text:'Duplicate bounded reply.'});
  assert.equal(replay.already_posted,true);
  assert.equal(telegramReplies.length,beforeReplies+1);
  parent=response.message_id;
}
incoming=[makePeerReply(62,76,parent)];
const beforeExhausted=deliveries.length;
assert.equal((await (await relay(relaySecret)).json()).status,'ok');
assert.equal(deliveries.length,beforeExhausted);
assert.equal((await toolCall('reply_to_peer_exchange',{update_id:62,message_id:76,text:'An extra reply.'})).status,'event_message_unavailable');
assert.equal(db.prepare('SELECT remaining FROM telegram_peer_anchors WHERE message_id=?').get(parent).remaining,0);
assert.deepEqual((await toolCall('read_addressed_telegram_messages',{next_offset:51})).questions
  .filter(row=>row.id>=60),[]);

const expiredSeed = await toolCall('post_to_telegram_group', {
  text: '/intakeprobe@PeerFixtureBot This exchange has an expired deadline.',
});
db.prepare('UPDATE telegram_peer_anchors SET expires_at = ? WHERE message_id = ?')
  .run(Math.floor(Date.now() / 1000) - 1, expiredSeed.message_id);
incoming = [makePeerReply(63, 77, expiredSeed.message_id)];
const beforeExpired = deliveries.length;
assert.equal((await (await relay(relaySecret)).json()).status, 'ok');
assert.equal(deliveries.length, beforeExpired);

const diagnostics=db.prepare("SELECT method,stages FROM doorbell_mcp_diagnostics").all();
const subscriptionTraces=diagnostics.filter(({method})=>method==="events/subscribe").map(({stages})=>JSON.parse(stages));
assert(subscriptionTraces.some(stages=>stages.at(-1).stage==="owner_rejected"));
assert(subscriptionTraces.some(stages=>stages.at(-1).callback_reason==="host_not_allowed"));
assert(subscriptionTraces.some(stages=>stages.some(entry=>entry.stage==="callback_validated" && entry.connectors_host)));
assert(subscriptionTraces.some(stages=>stages.at(-1).stage==="subscription_committed"));
assert(diagnostics.some(({method})=>method==="dot_telegram_status"));
const traceText=JSON.stringify(diagnostics);
for(const privateValue of [p.delivery.url,p.delivery.secret,rotated.delivery.secret,relaySecret,"owner@example.test","owner-test"]) {
  assert(!traceText.includes(privateValue));
}
console.log('Synthetic wake, signed Telegram arrivals, shared polling, bounded peer exchanges, and timer fallback tests passed.');
