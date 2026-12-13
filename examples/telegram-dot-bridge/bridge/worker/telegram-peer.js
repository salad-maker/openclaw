const peerReplyLimit = 3;
const peerExchangeLifetime = 900;
const peerTimestampSkew = 10;
let peerCleanupAfter = 0;

export function stagePeerReply(db, {updateId,messageId,parentId,text,receivedAt,lease}) {
  const now=Math.floor(Date.now()/1000);
  return db.prepare(
    "INSERT OR IGNORE INTO telegram_peer_inbox (update_id,message_id,parent_id,text,received_at) " +
    "SELECT ?,?,?,?,? FROM telegram_ingress_state WHERE id=1 AND lease_id=? AND ? BETWEEN ? AND ?"
  ).bind(updateId,messageId,parentId,text,receivedAt,lease,receivedAt,now-peerExchangeLifetime,now+peerTimestampSkew);
}

export async function recordDotExchangeRoot(db, {messageId,postedAt}) {
  if (!Number.isSafeInteger(messageId) || messageId<=0 || !Number.isSafeInteger(postedAt) || postedAt<=0) return;
  await db.prepare(
    "INSERT OR IGNORE INTO telegram_peer_anchors (message_id,root_id,remaining,posted_at,expires_at) VALUES (?,?,?,?,?)"
  ).bind(messageId,messageId,peerReplyLimit,postedAt,postedAt+peerExchangeLifetime).run();
}

export async function cleanExpiredPeerExchanges(db,now=Math.floor(Date.now()/1000)) {
  if (now<peerCleanupAfter) return;
  await db.batch([
    db.prepare(
      "DELETE FROM telegram_peer_inbox WHERE update_id IN (" +
      "SELECT update_id FROM telegram_peer_inbox WHERE received_at<? ORDER BY received_at LIMIT 128)"
    ).bind(now-peerExchangeLifetime),
    db.prepare(
      "DELETE FROM telegram_peer_anchors WHERE message_id IN (" +
      "SELECT message_id FROM telegram_peer_anchors WHERE expires_at<=? ORDER BY expires_at LIMIT 128)"
    ).bind(now),
  ]);
  peerCleanupAfter=now+60;
}

export async function emitPeerInboxEvents(db,deliver) {
  const now=Math.floor(Date.now()/1000);
  await cleanExpiredPeerExchanges(db,now);
  const {results}=await db.prepare(
    "SELECT i.update_id,i.message_id,i.parent_id,i.received_at,i.event_attempts " +
    "FROM telegram_peer_inbox i JOIN telegram_peer_anchors a ON a.message_id=i.parent_id " +
    "WHERE i.event_state='pending' AND i.reply_state='pending' AND i.event_next_at<=? AND a.expires_at>? " +
    "AND a.remaining>0 AND i.received_at>=a.posted_at-? " +
    "AND (a.claimed_update_id IS NULL OR a.claimed_update_id=i.update_id) ORDER BY i.update_id LIMIT 2"
  ).bind(now,now,peerTimestampSkew).all();
  for (const row of results) {
    const attemptAt=Math.floor(Date.now()/1000);
    // A Dot message can continue through only one Peer reply, even across concurrent polls.
    const reserved=await db.prepare(
      "UPDATE telegram_peer_anchors SET claimed_update_id=? WHERE message_id=? AND remaining>0 " +
      "AND expires_at>? AND (claimed_update_id IS NULL OR claimed_update_id=?)"
    ).bind(row.update_id,row.parent_id,attemptAt,row.update_id).run();
    if (!reserved.meta.changes) continue;
    const attempt=row.event_attempts+1;
    const claim=await db.prepare(
      "UPDATE telegram_peer_inbox SET event_attempts=?,event_next_at=? WHERE update_id=? " +
      "AND reply_state='pending' AND event_state='pending' AND event_attempts=? AND event_next_at<=?"
    ).bind(attempt,attemptAt+60,row.update_id,row.event_attempts,attemptAt).run();
    if (!claim.meta.changes) continue;
    let outcome;
    try {
      outcome=await deliver({update_id:row.update_id,message_id:row.message_id,received_at:row.received_at});
    } catch {
      outcome={status:"retry"};
    }
    const finishedAt=Math.floor(Date.now()/1000);
    const next=finishedAt+(outcome.status==="inactive" ? 15 : Math.min(900,15*2**attempt));
    let deliveryState="pending";
    if (outcome.status==="accepted") deliveryState="accepted";
    if (outcome.status==="permanent" || (outcome.status==="retry" && attempt>=6)) deliveryState="failed";
    await db.prepare(
      "UPDATE telegram_peer_inbox SET event_state=?,event_next_at=?,event_attempts=? WHERE update_id=? AND event_attempts=?"
    ).bind(deliveryState,next,outcome.status==="inactive" ? row.event_attempts : attempt,row.update_id,attempt).run();
  }
}

export async function findPeerReply(db, {updateId,messageId}) {
  const now=Math.floor(Date.now()/1000);
  const {results}=await db.prepare(
    "SELECT i.update_id,i.message_id,i.parent_id,i.received_at,i.text,i.reply_state,i.reply_message_id,a.root_id,a.remaining,a.expires_at " +
    "FROM telegram_peer_inbox i JOIN telegram_peer_anchors a ON a.message_id=i.parent_id " +
    "WHERE i.update_id=? AND i.message_id=? AND a.claimed_update_id=i.update_id AND a.remaining>0 AND a.expires_at>?"
  ).bind(updateId,messageId,now).all();
  return results[0];
}

export async function claimPeerReply(db,item) {
  const now=Math.floor(Date.now()/1000);
  const claimed=await db.prepare(
    "UPDATE telegram_peer_inbox SET reply_state='sending' WHERE update_id=? AND message_id=? AND reply_state='pending' " +
    "AND EXISTS (SELECT 1 FROM telegram_peer_anchors a WHERE a.message_id=telegram_peer_inbox.parent_id " +
    "AND a.claimed_update_id=telegram_peer_inbox.update_id AND a.remaining>0 AND a.expires_at>?)"
  ).bind(item.update_id,item.message_id,now).run();
  return claimed.meta.changes===1;
}

export async function recordPeerReply(db,item,{status,replyId,postedAt}) {
  const hasVerifiedPost=status==="posted" && Number.isSafeInteger(replyId) && replyId>0 && Number.isSafeInteger(postedAt) && postedAt>0;
  const replyState=hasVerifiedPost ? "posted" : status==="pending" ? "pending" : "uncertain";
  const record=db.prepare(
    "UPDATE telegram_peer_inbox SET reply_state=?,reply_message_id=? WHERE update_id=? AND message_id=? AND reply_state='sending'"
  ).bind(replyState,hasVerifiedPost ? replyId : null,item.update_id,item.message_id);
  if (!hasVerifiedPost) {
    await record.run();
    return;
  }
  // Publish the successor only after Telegram confirms the send. Keep the original cap and deadline.
  await db.batch([
    record,
    db.prepare(
      "INSERT OR IGNORE INTO telegram_peer_anchors (message_id,root_id,remaining,posted_at,expires_at) " +
      "SELECT ?,a.root_id,a.remaining-1,?,a.expires_at FROM telegram_peer_inbox i " +
      "JOIN telegram_peer_anchors a ON a.message_id=i.parent_id WHERE i.update_id=? AND i.message_id=? " +
      "AND i.reply_state='posted' AND i.reply_message_id=? AND a.claimed_update_id=i.update_id AND a.remaining>0 AND a.expires_at>?"
    ).bind(replyId,postedAt,item.update_id,item.message_id,replyId,postedAt),
  ]);
}
