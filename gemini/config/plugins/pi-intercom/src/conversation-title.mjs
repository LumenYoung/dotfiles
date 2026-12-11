export function getLsConfig(env = process.env) {
  const lsAddress = env?.ANTIGRAVITY_LS_ADDRESS?.trim() || "";
  const csrfToken = env?.ANTIGRAVITY_CSRF_TOKEN?.trim() || "";
  if (!lsAddress || !csrfToken) return null;
  return { lsAddress, csrfToken };
}

async function callConversationService({ lsAddress, csrfToken, method, body, fetchImpl, timeoutMs }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    const res = await fetchImpl(`http://${lsAddress}/product.v1.ConversationService/${method}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Connect-Protocol-Version": "1",
        "x-antigravity-csrf-token": csrfToken,
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    if (!res.ok) return { ok: false, status: res.status, data: null };
    const data = await res.json().catch(() => null);
    return { ok: true, status: res.status, data };
  } catch (err) {
    return { ok: false, status: 0, error: err instanceof Error ? err.message : String(err), data: null };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Ensure an Antigravity conversation's user-visible title (`annotations.title`)
 * matches the session's explicit pi-intercom alias. Fails open on any error so
 * hooks and MCP calls are never blocked.
 */
export async function syncConversationTitle({
  conversationId,
  title,
  lsAddress,
  csrfToken,
  fetchImpl = globalThis.fetch,
  timeoutMs = 1500,
} = {}) {
  const desired = typeof title === "string" ? title.trim() : "";
  if (!conversationId || !desired || !lsAddress || !csrfToken || typeof fetchImpl !== "function") {
    return { updated: false, reason: "missing_config" };
  }

  const current = await callConversationService({
    lsAddress,
    csrfToken,
    method: "GetConversation",
    body: { conversationId },
    fetchImpl,
    timeoutMs,
  });
  if (!current.ok) {
    return { updated: false, reason: "get_failed", status: current.status };
  }

  const previous = current.data?.annotations?.title || "";
  if (previous === desired) {
    return { updated: false, reason: "already_matches", title: desired };
  }

  const updated = await callConversationService({
    lsAddress,
    csrfToken,
    method: "UpdateConversation",
    body: {
      conversationId,
      annotations: { title: desired },
    },
    fetchImpl,
    timeoutMs,
  });

  if (!updated.ok) {
    return { updated: false, reason: "update_failed", status: updated.status, previous, title: desired };
  }
  return { updated: true, previous, title: desired };
}
