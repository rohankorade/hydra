/**
 * Spec-compliant browser SSE stream reader (`\r?\n\r?\n` frame parser with EOF flush)
 * and persistent `/api/events` real-time pub/sub connection manager.
 */
export async function readSseResponseStream(response, { onEvent, signal = null } = {}) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8");
  let buffer = "";

  function processBlock(rawBlock) {
    if (!rawBlock) return;
    const lines = rawBlock.split(/\r?\n/);
    let eventName = "message";
    const dataLines = [];

    for (const line of lines) {
      if (!line || line.startsWith(":")) continue;
      const idx = line.indexOf(":");
      let field = line;
      let val = "";
      if (idx !== -1) {
        field = line.slice(0, idx);
        val = line.slice(idx + 1);
        if (val.startsWith(" ")) val = val.slice(1);
      }
      if (field === "event") {
        eventName = val.trim() || "message";
      } else if (field === "data") {
        dataLines.push(val);
      }
    }

    if (dataLines.length === 0) return;
    const rawData = dataLines.join("\n").trim();
    if (!rawData || rawData === "[DONE]") return;

    let parsed = null;
    try {
      parsed = JSON.parse(rawData);
    } catch {
      // ignore malformed JSON frame
      return;
    }
    onEvent?.(eventName, parsed);
  }

  try {
    while (true) {
      if (signal?.aborted) break;
      const { value, done } = await reader.read();
      if (done) {
        buffer += decoder.decode();
        break;
      }
      buffer += decoder.decode(value, { stream: true });
      const blocks = buffer.split(/\r?\n\r?\n/);
      buffer = blocks.pop() ?? "";
      for (const block of blocks) {
        processBlock(block);
      }
    }

    if (buffer.trim()) {
      for (const block of buffer.split(/\r?\n\r?\n/)) {
        processBlock(block);
      }
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // ignore
    }
  }
}

export function subscribeRealtimeBus({ onEvent, onStatusChange } = {}) {
  let es = null;
  let retryAttempt = 0;
  let reconnectTimer = null;
  let closed = false;

  const EVENT_TYPES = [
    "connected",
    "keys_updated",
    "credit_update",
    "chat_created",
    "chat_updated",
    "chat_deleted",
    "chat_compacted",
    "message_saved",
    "workbench_run_saved",
    "workbench_runs_cleared",
    "catalog_synced"
  ];

  function connect() {
    if (closed) return;
    if (es) {
      try {
        es.close();
      } catch {
        // ignore
      }
    }

    es = new EventSource("/api/events");

    es.onopen = () => {
      retryAttempt = 0;
      onStatusChange?.("connected");
    };

    for (const evtName of EVENT_TYPES) {
      es.addEventListener(evtName, (e) => {
        if (!e.data) return;
        try {
          const payload = JSON.parse(e.data);
          onEvent?.(evtName, payload);
        } catch {
          // ignore
        }
      });
    }

    es.onerror = () => {
      onStatusChange?.("reconnecting");
      try {
        es.close();
      } catch {
        // ignore
      }
      es = null;
      if (closed) return;
      retryAttempt += 1;
      const delay = Math.min(12_000, 1000 * Math.pow(1.6, Math.min(retryAttempt, 6)));
      reconnectTimer = setTimeout(connect, delay);
    };
  }

  connect();

  return () => {
    closed = true;
    if (reconnectTimer) clearTimeout(reconnectTimer);
    if (es) es.close();
  };
}
