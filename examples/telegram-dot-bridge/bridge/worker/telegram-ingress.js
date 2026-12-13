const telegramMaximumAge = 10800;
const telegramOffsetResetAfter = 6 * 86400;

async function telegramInboxRow(db, sql, ...args) {
  const {results}=await db.prepare(sql).bind(...args).all();
  return results[0];
}

export async function pollTelegramInbox({db,fetchUpdates,extract,stagePeerReply,bootstrapOffset,waitSeconds}) {
  const now=Math.floor(Date.now()/1000);
  if (bootstrapOffset!==undefined) {
    await db.prepare(
      "INSERT OR IGNORE INTO telegram_ingress_state (id,next_offset,last_update_at) VALUES (1,?,?)"
    ).bind(bootstrapOffset,now).run();
  }
  const lease=crypto.randomUUID();
  const locked=await db.prepare(
    "UPDATE telegram_ingress_state SET lease_id=?,lease_until=? WHERE id=1 AND lease_until<=?"
  ).bind(lease,now+60,now).run();
  if (!locked.meta.changes) {
    const state=await telegramInboxRow(db,"SELECT id FROM telegram_ingress_state WHERE id=?",1);
    return {status:state ? "busy" : "waiting_for_timer"};
  }
  try {
    const state=await telegramInboxRow(db,
      "SELECT next_offset,last_update_at,last_cleanup_at FROM telegram_ingress_state WHERE id=? AND lease_id=?",1,lease);
    if (now-state.last_cleanup_at>=900) {
      await db.batch([
        db.prepare("DELETE FROM telegram_ingress_inbox WHERE received_at<?").bind(now-telegramMaximumAge),
        db.prepare("UPDATE telegram_ingress_state SET last_cleanup_at=? WHERE id=1 AND lease_id=?").bind(now,lease),
      ]);
    }
    const offset=now-state.last_update_at>=telegramOffsetResetAfter ? 0 : state.next_offset;
    const response=await fetchUpdates(offset,waitSeconds);
    if (!response.ok || !Array.isArray(response.data)) return {status:"telegram_unavailable",code:response.code};

    let next=offset;
    const writes=[];
    for (const update of response.data) {
      if (!Number.isSafeInteger(update.update_id) || update.update_id<0) continue;
      next=Math.max(next,update.update_id+1);
      const item=extract(update,now);
      if (!item) continue;
      if (item.kind==="peer_reply") {
        writes.push(stagePeerReply(db,{
          updateId:update.update_id,messageId:item.id,parentId:item.parentId,text:item.text,receivedAt:item.date,lease,
        }));
        continue;
      }
      writes.push(db.prepare(
        "INSERT OR IGNORE INTO telegram_ingress_inbox (update_id,message_id,kind,text,parent_text,received_at) " +
        "SELECT ?,?,?,?,?,? FROM telegram_ingress_state WHERE id=1 AND lease_id=?"
      ).bind(update.update_id,item.id,item.kind,item.text??null,item.parent_text??null,item.date,lease));
    }
    if (next!==state.next_offset || next!==offset) {
      writes.push(db.prepare(
        "UPDATE telegram_ingress_state SET next_offset=?,last_update_at=? WHERE id=1 AND lease_id=?"
      ).bind(next,now,lease));
    }
    if (writes.length) await db.batch(writes);
    return {status:"ok"};
  } finally {
    await db.prepare("UPDATE telegram_ingress_state SET lease_id=NULL,lease_until=0 WHERE id=1 AND lease_id=?").bind(lease).run();
  }
}

export async function readPendingTelegramInbox(db,cursor) {
  const now=Math.floor(Date.now()/1000);
  const state=await telegramInboxRow(db,"SELECT next_offset FROM telegram_ingress_state WHERE id=?",1);
  const floor=cursor<=(state?.next_offset??0) ? cursor : 0;
  const {results}=await db.prepare(
    "SELECT update_id,message_id,kind,text,parent_text FROM telegram_ingress_inbox " +
    "WHERE kind='human' AND reply_state='pending' AND received_at>=? ORDER BY update_id LIMIT 6"
  ).bind(now-telegramMaximumAge).all();
  const rows=results.slice(0,5);
  return {
    next_offset:Math.max(floor,results.length>5 ? rows.at(-1).update_id+1 : state?.next_offset??0),
    questions:rows.filter(row=>row.kind==="human").map(row=>({
      id:row.message_id, update_id:row.update_id, text:row.text, parent_text:row.parent_text??undefined,
    })),
  };
}

export function findTelegramInboxItem(db,messageId) {
  return telegramInboxRow(db,
    "SELECT update_id,message_id,text,parent_text,reply_state,reply_message_id FROM telegram_ingress_inbox " +
    "WHERE message_id=? AND kind='human' AND received_at>=?",
    messageId,Math.floor(Date.now()/1000)-telegramMaximumAge);
}

export async function emitTelegramInboxEvents(db,deliver) {
  const now=Math.floor(Date.now()/1000);
  const {results}=await db.prepare(
    "SELECT update_id,message_id,received_at,event_attempts FROM telegram_ingress_inbox WHERE kind='human' " +
    "AND reply_state='pending' AND event_state='pending' AND event_next_at<=? AND received_at>=? " +
    "ORDER BY update_id LIMIT 2"
  ).bind(now,now-telegramMaximumAge).all();
  for (const row of results) {
    const attempt=row.event_attempts+1;
    const claim=await db.prepare(
      "UPDATE telegram_ingress_inbox SET event_attempts=?,event_next_at=? WHERE update_id=? " +
      "AND reply_state='pending' AND event_state='pending' AND event_attempts=? AND event_next_at<=?"
    ).bind(attempt,now+60,row.update_id,row.event_attempts,now).run();
    if (!claim.meta.changes) continue;
    const outcome=await deliver(row);
    const finishedAt=Math.floor(Date.now()/1000);
    const next=outcome.status==="inactive" ? finishedAt+15 : finishedAt+Math.min(900,15*2**attempt);
    let deliveryState="pending";
    if (outcome.status==="accepted") deliveryState="accepted";
    if (outcome.status==="permanent" || (outcome.status==="retry" && attempt>=6)) deliveryState="failed";
    await db.prepare(
      "UPDATE telegram_ingress_inbox SET event_state=?,event_next_at=?,event_attempts=? WHERE update_id=? AND event_attempts=?"
    ).bind(deliveryState,next,outcome.status==="inactive" ? row.event_attempts : attempt,row.update_id,attempt).run();
  }
}

export async function claimTelegramReply(db,item,source) {
  const claimed=await db.prepare(
    "UPDATE telegram_ingress_inbox SET reply_state='sending',reply_source=? WHERE update_id=? AND reply_state='pending'"
  ).bind(source,item.update_id).run();
  return claimed.meta.changes===1;
}

export async function recordTelegramReply(db,item,status,replyId=null) {
  await db.prepare(
    "UPDATE telegram_ingress_inbox SET reply_state=?,reply_message_id=? WHERE update_id=? AND reply_state='sending'"
  ).bind(status,replyId,item.update_id).run();
}
