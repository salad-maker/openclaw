const name = "dot.doorbell_probe";
const ttl = 900;
const telegramEventName = "dot.telegram_message";
export const peerReplyEventName = "dot.peer_reply";
const telegramSubscriptionTtl = 3600;
const verificationCacheSeconds = 600;
const signingRotationSeconds = 300;
const encoder = new TextEncoder();
const connectorsCallbackHost = "connectors.api.openai.com";
export const doorbellTool = {
  name: "ring_dot_test_doorbell",
  description: "Send one synthetic wake probe to an already subscribed ChatGPT Dot. No Telegram data is read or sent. Reports transport acceptance only.",
  annotations: {readOnlyHint:false, destructiveHint:false, idempotentHint:true, openWorldHint:true},
  inputSchema: {type:"object", properties:{}, additionalProperties:false},
};
const event = {
  name, description: "One synthetic Dot wake test without any Telegram data.",
  delivery: ["webhook"], inputSchema: {type:"object",properties:{},additionalProperties:false},
  payloadSchema:{type:"object",properties:{probe_id:{type:"string"}},required:["probe_id"],additionalProperties:false},
};
const telegramEvent = {
  name: telegramEventName,
  description: "A new human message addressed to the Dot in the configured Telegram group. Contains message IDs only.",
  delivery: ["webhook"],
  inputSchema: {type:"object",properties:{},additionalProperties:false},
  payloadSchema: {
    type:"object",
    properties:{
      message_id:{type:"integer",minimum:1,maximum:Number.MAX_SAFE_INTEGER},
      update_id:{type:"integer",minimum:0,maximum:Number.MAX_SAFE_INTEGER},
    },
    required:["message_id","update_id"],
    additionalProperties:false,
  },
};
const peerReplyEvent = {
  ...telegramEvent,
  name: peerReplyEventName,
  description: "A verified native peer reply to the Dot in a bounded exchange in the configured Telegram group. Contains message IDs only.",
};
const isTelegramEvent = eventName => eventName===telegramEventName || eventName===peerReplyEventName;
function validateCallback(url) {
  if (typeof url!=="string" || url.length>2048) return {reason:"invalid_url"};
  try {
    const destination=new URL(url);
    if (destination.protocol!=="https:") return {reason:"https_required"};
    if (destination.port && destination.port!=="443") return {reason:"port_rejected"};
    if (destination.username || destination.password || destination.hash) return {reason:"userinfo_or_fragment"};
    if (destination.hostname!==connectorsCallbackHost) return {reason:"host_not_allowed"};
    if (destination.pathname==="/") return {reason:"path_required"};
    return {url:destination.href,connectorsHost:destination.hostname===connectorsCallbackHost};
  } catch { return {reason:"invalid_url"}; }
}
function keyBytes(secret) {
  try {
    if(typeof secret!=="string" || !/^whsec_[A-Za-z0-9+/]{32,88}={0,2}$/.test(secret)) return null;
    const k=Uint8Array.from(atob(secret.slice(6)),x=>x.charCodeAt(0));
    return k.length>=24 && k.length<=64 ? k:null;
  } catch { return null; }
}
const empty = x => x === undefined || x && typeof x==="object" && !Array.isArray(x) && Object.keys(x).length===0;
const toHex = bytes => Array.from(new Uint8Array(bytes), x=>x.toString(16).padStart(2,"0")).join("");
const signature = b => btoa(String.fromCharCode(...new Uint8Array(b)));
async function transmit(fetcher, url, id, key, webhookId, payload, previousKey) {
  const body=JSON.stringify(payload);
  const timestamp=String(Math.floor(Date.now()/1000));
  const signedBody=encoder.encode(webhookId+"."+timestamp+"."+body);
  const keys=previousKey ? [key,previousKey] : [key];
  const signatures=await Promise.all(keys.map(async rawKey => {
    const hmac=await crypto.subtle.importKey("raw",rawKey,{name:"HMAC",hash:"SHA-256"},false,["sign"]);
    return "v1,"+signature(await crypto.subtle.sign("HMAC",hmac,signedBody));
  }));
  return fetcher(url,{method:"POST",redirect:"manual",signal:AbortSignal.timeout(7000),body,headers:{
    "content-type":"application/json","webhook-id":webhookId,"webhook-timestamp":timestamp,
    "webhook-signature":signatures.join(" "),"X-MCP-Subscription-Id":id}});
}
function telegramGrantSeconds(ttlMs) {
  if (ttlMs===undefined || ttlMs===null) return telegramSubscriptionTtl;
  if (!Number.isSafeInteger(ttlMs) || ttlMs<=0) return null;
  return Math.min(86400,Math.max(60,Math.floor(ttlMs/1000)));
}
async function telegramSubscriptions(db, columns, now, eventName) {
  if (!db || !isTelegramEvent(eventName)) return [];
  const active=await db.prepare(
    "SELECT "+columns+" FROM telegram_event_subscriptions WHERE event_name=? AND expires>? LIMIT 2"
  ).bind(eventName,now).all();
  return active.results;
}
export async function hasTelegramEventSubscription(db,eventName=telegramEventName) {
  return (await telegramSubscriptions(db,"id",Math.floor(Date.now()/1000),eventName)).length===1;
}
export async function deliverTelegramEvent({db,fetcher,updateId,messageId,receivedAt,eventName=telegramEventName}) {
  if (!isTelegramEvent(eventName) || !Number.isSafeInteger(updateId) || updateId<0 || !Number.isSafeInteger(messageId) || messageId<1 ||
      !Number.isSafeInteger(receivedAt) || receivedAt<0 || receivedAt>8640000000000) {
    return {status:"permanent"};
  }
  const now=Math.floor(Date.now()/1000);
  const active=await telegramSubscriptions(db,"id,url,secret,expires,previous_secret,previous_until",now,eventName);
  if (active.length!==1) return {status:"inactive"};
  const subscription=active[0];
  const {url}=validateCallback(subscription.url);
  const key=keyBytes(subscription.secret);
  if (!url || !key) return {status:"permanent"};
  const previousKey=subscription.previous_until>now ? keyBytes(subscription.previous_secret) : undefined;
  const eventPrefix=eventName===peerReplyEventName ? "evt_peer_reply_" : "evt_telegram_";
  const eventId=eventPrefix+updateId+"_"+messageId;
  let response;
  try {
    response=await transmit(fetcher,url,subscription.id,key,eventId,{
      eventId,
      name:eventName,
      timestamp:new Date(receivedAt*1000).toISOString(),
      data:{message_id:messageId,update_id:updateId},
      cursor:null,
    },previousKey);
  } catch {
    return {status:"retry"};
  }
  const http_status=response.status;
  if (response.ok) return {status:"accepted",http_status};
  if (http_status===410) {
    try {
      await db.prepare(
        "DELETE FROM telegram_event_subscriptions WHERE id=? AND secret=? AND expires=? AND event_name=?"
      ).bind(subscription.id,subscription.secret,subscription.expires,eventName).run();
    } catch {
      console.warn("dot_mcp could not remove a retired Telegram subscription");
    }
  }
  const retryable=http_status===408 || http_status===429 || http_status>=500;
  return {status:retryable?"retry":"permanent",http_status};
}
async function verifyCallback(fetcher,url,id,key,trace) {
  const challenge=crypto.randomUUID();
  trace?.("callback_started");
  const check=await transmit(fetcher,url,id,key,"msg_verification_"+crypto.randomUUID(),{type:"verification",challenge});
  trace?.("callback_http",{status:check.status});
  if (!check.ok) {
    if (check.status>=500) return "http_5xx";
    if (check.status>=400) return "http_4xx";
    return "challenge_failed";
  }
  const reader=check.body?.getReader();
  if (!reader) return "challenge_failed";
  const bytes=new Uint8Array(2048);
  let size=0;
  for (;;) {
    const piece=await reader.read();
    if (piece.done) break;
    if (size+piece.value.byteLength>bytes.length) {
      await reader.cancel();
      return "challenge_failed";
    }
    bytes.set(piece.value,size);
    size+=piece.value.byteLength;
  }
  let echoed;
  try { echoed=JSON.parse(new TextDecoder().decode(bytes.subarray(0,size))).challenge; } catch {}
  if (typeof echoed!=="string" || echoed.length!==challenge.length ||
      Array.from(challenge).reduce((x,c,i)=>x|(c.charCodeAt(0)^echoed.charCodeAt(i)),0)!==0) {
    return "challenge_failed";
  }
  trace?.("callback_verified");
  return null;
}
async function storeTelegramSubscription(db,{id,principal,url,secret,expires,verifiedUntil,now,eventName}) {
  await db.prepare("DELETE FROM telegram_event_subscriptions WHERE expires<=?").bind(now).run();
  await db.prepare(
    "INSERT INTO telegram_event_subscriptions (id,principal,url,secret,expires,verified_until,event_name) VALUES (?,?,?,?,?,?,?) " +
    "ON CONFLICT(id) DO UPDATE SET url=excluded.url,secret=excluded.secret,expires=excluded.expires,verified_until=excluded.verified_until," +
    "previous_secret=CASE WHEN secret<>excluded.secret THEN secret WHEN previous_until>? THEN previous_secret ELSE NULL END," +
    "previous_until=CASE WHEN secret<>excluded.secret THEN ? WHEN previous_until>? THEN previous_until ELSE 0 END"
  ).bind(id,principal,url,secret,expires,verifiedUntil,eventName,now,now+signingRotationSeconds,now).run();
}
export async function doorbell({method,params,principal,env,reply,error,result,fetcher,trace}) {
  if(method==="events/list") {
    trace?.("catalog_returned");
    return reply({events:[event,telegramEvent,peerReplyEvent]});
  }
  if(!["events/subscribe","events/unsubscribe","tools/call"].includes(method)) return error(-32601,"Method not found");
  const db=env.DOORBELL_DB;
  if(!db) {
    trace?.("storage_binding_missing",{rpc_code:-32603});
    return error(-32603,"Probe storage unavailable");
  }
  const now=Math.floor(Date.now()/1000);
  const eventName=params?.name;
  const telegramLive=isTelegramEvent(eventName);
  let operation="subscription_setup";
  try {
    if(method==="events/unsubscribe" || method==="events/subscribe") {
      const destination=validateCallback(params?.delivery?.url);
      const {url}=destination;
      const eventMatches=eventName===name || telegramLive;
      const argumentsValid=Boolean(empty(params?.arguments));
      const webhookMode=params?.delivery?.mode==="webhook";
      if(!eventMatches || !argumentsValid || !webhookMode || !url) {
        trace?.("parameters_rejected", {
          event_matches:eventMatches, arguments_valid:argumentsValid,
          webhook_mode:webhookMode, callback_allowed:Boolean(url), callback_reason:destination.reason, rpc_code:-32602,
        });
        return error(-32602,"Invalid event request or callback destination");
      }
      trace?.("callback_validated",{connectors_host:destination.connectorsHost,event_name:eventName});
      const id="sub_"+toHex(await crypto.subtle.digest("SHA-256",encoder.encode(JSON.stringify([principal,eventName,url]))));
      if(method==="events/unsubscribe") {
        operation="unsubscribe_storage";
        if (telegramLive) {
          await db.prepare("DELETE FROM telegram_event_subscriptions WHERE id=? AND principal=? AND event_name=?").bind(id,principal,eventName).run();
        } else {
          await db.prepare("DELETE FROM doorbell_probe_subscriptions WHERE id=? AND principal=?").bind(id,principal).run();
        }
        trace?.("unsubscribed");
        return reply({});
      }
      const secret=params.delivery.secret;
      const k=keyBytes(secret);
      const cursorValid=params.cursor===undefined || params.cursor===null;
      const ttlSeconds=telegramLive ? telegramGrantSeconds(params.ttlMs) : ttl;
      if(!k || !cursorValid || ttlSeconds===null) {
        trace?.("parameters_rejected",{key_valid:Boolean(k),cursor_valid:cursorValid,ttl_valid:ttlSeconds!==null,rpc_code:-32602});
        return error(-32602,"Invalid signing key, cursor, or lifetime");
      }

      let verifiedUntil=0;
      if (telegramLive) {
        operation="subscription_lookup";
        const known=await db.prepare(
          "SELECT verified_until FROM telegram_event_subscriptions WHERE id=? AND secret=? AND expires>? AND verified_until>? AND event_name=?"
        ).bind(id,secret,now,now,eventName).all();
        verifiedUntil=known.results[0]?.verified_until ?? 0;
      }
      if (verifiedUntil>now) {
        trace?.("callback_verification_cached");
      } else {
        operation="callback_verification";
        const failureReason=await verifyCallback(fetcher,url,id,k,trace);
        if (failureReason) {
          trace?.("callback_rejected",{rpc_code:-32015,reason:failureReason});
          return error(-32015,"Callback challenge failed",{reason:failureReason});
        }
        verifiedUntil=Math.floor(Date.now()/1000)+verificationCacheSeconds;
      }
      operation="subscription_storage";
      const expires=now+ttlSeconds;
      if (telegramLive) {
        await storeTelegramSubscription(db,{id,principal,url,secret,expires,verifiedUntil,now,eventName});
      } else {
        await db.prepare("DELETE FROM doorbell_probe_subscriptions WHERE expires<=?").bind(now).run();
        await db.prepare("INSERT INTO doorbell_probe_subscriptions (id,principal,url,secret,expires,fired) VALUES (?,?,?,?,?,0) ON CONFLICT(id) DO UPDATE SET url=excluded.url,secret=CASE WHEN fired=0 THEN excluded.secret ELSE '' END,expires=excluded.expires")
          .bind(id,principal,url,secret,expires).run();
      }
      trace?.("subscription_committed");
      return reply({id,refreshBefore:new Date(expires*1000).toISOString(),cursor:null,truncated:false});
    }

    if(!empty(params?.arguments)) return error(-32602,"The probe takes no arguments");
    const active=await db.prepare("SELECT id,url,secret FROM doorbell_probe_subscriptions WHERE principal=? AND expires>? AND fired=0 LIMIT 2").bind(principal,now).all();
    if(active.results.length!==1) return reply(result({status:active.results.length?"multiple_active_subscriptions":"no_unused_active_subscription"},true));
    const s=active.results[0], {url:u}=validateCallback(s.url), k=keyBytes(s.secret);
    if(!u || !k) return reply(result({status:"stored_subscription_invalid"},true));
    const claim=await db.prepare("UPDATE doorbell_probe_subscriptions SET fired=1,secret='' WHERE id=? AND principal=? AND fired=0 AND expires>?").bind(s.id,principal,now).run();
    if(claim.meta.changes!==1) return reply(result({status:"already_claimed"},true));
    const probe_id="evt_"+crypto.randomUUID();
    try {
      const res=await transmit(fetcher,u,s.id,k,probe_id,{eventId:probe_id,name,timestamp:new Date().toISOString(),data:{probe_id},cursor:null});
      return reply(result({status:res.ok?"transport_accepted":"callback_rejected",http_status:res.status,probe_id},!res.ok));
    } catch { return reply(result({status:"delivery_uncertain_do_not_retry",probe_id},true)); }
  } catch (failure) {
    const timeout=failure?.name==="TimeoutError" || failure?.name==="AbortError";
    if (telegramLive && operation==="callback_verification") {
      const reason=timeout ? "timeout" : "connection_refused";
      trace?.("callback_rejected",{rpc_code:-32015,reason});
      return error(-32015,"Callback endpoint unavailable",{reason});
    }
    trace?.("operation_failed",{operation,timeout,rpc_code:-32603});
    return error(-32603,"Event request failed");
  }
}
