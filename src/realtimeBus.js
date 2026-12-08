/**
 * Real-time localhost Server-Sent Events (SSE) Pub/Sub Bus (`GET /api/events`).
 * Broadcasts live database mutations, streaming state transitions, context compaction
 * checkpoints, and real-time Credit balance deductions across all connected tabs.
 */
const subscribers = new Set();
let heartbeatTimer = null;

function ensureHeartbeat() {
  if (heartbeatTimer || subscribers.size === 0) return;
  heartbeatTimer = setInterval(() => {
    if (subscribers.size === 0) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
      return;
    }
    for (const client of subscribers) {
      try {
        if (!client.writableEnded) {
          client.write(`: heartbeat ${Date.now()}\n\n`);
        } else {
          subscribers.delete(client);
        }
      } catch {
        subscribers.delete(client);
      }
    }
  }, 20_000);
  heartbeatTimer.unref?.();
}

export function subscribeRealtimeClient(res, initialState = null) {
  res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.flushHeaders?.();

  subscribers.add(res);
  ensureHeartbeat();

  if (initialState) {
    res.write(`event: connected\ndata: ${JSON.stringify(initialState)}\n\n`);
  } else {
    res.write(`event: connected\ndata: ${JSON.stringify({ ts: new Date().toISOString() })}\n\n`);
  }

  res.on("close", () => {
    subscribers.delete(res);
  });
}

export function broadcastRealtimeEvent(eventType, payload = {}) {
  if (subscribers.size === 0) return;
  const envelope = JSON.stringify({
    type: eventType,
    ts: new Date().toISOString(),
    ...payload
  });
  const frame = `event: ${eventType}\ndata: ${envelope}\n\n`;

  for (const client of subscribers) {
    try {
      if (!client.writableEnded) {
        client.write(frame);
      } else {
        subscribers.delete(client);
      }
    } catch {
      subscribers.delete(client);
    }
  }
}

export function getRealtimeSubscriberCount() {
  return subscribers.size;
}

export function closeAllRealtimeSubscribers() {
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
  for (const client of subscribers) {
    try {
      if (!client.writableEnded) {
        client.end();
      }
    } catch {
      // ignore
    }
  }
  subscribers.clear();
}
