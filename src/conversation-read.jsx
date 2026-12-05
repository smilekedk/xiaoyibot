import { useEffect, useRef } from "react";
import { api } from "./api";
import { hasUnreadCompletion } from "../shared/conversation-activity.mjs";

// Acknowledge only messages actually loaded in the visible chat. The server
// caps the cursor to that conversation, so concurrent completions stay unread.
export function useConversationRead({
  conversation,
  completion,
  messages,
  enabled,
  scrollArea,
}) {
  const acknowledged = useRef(new Map());
  const pending = useRef(new Set());
  useEffect(() => {
    if (!enabled || !hasUnreadCompletion(completion)) return;
    const throughSeq = messages.reduce(
      (seq, message) =>
        message.conversation === conversation
          ? Math.max(seq, message.seq || 0)
          : seq,
      0,
    );
    if (!throughSeq || throughSeq < completion.seq) return;
    const key = `${conversation}:${throughSeq}`;
    let active = true;
    const read = () => {
      const node = scrollArea.current;
      if (
        !active ||
        document.visibilityState !== "visible" ||
        !document.hasFocus() ||
        (node && node.scrollHeight - node.scrollTop - node.clientHeight > 80) ||
        pending.current.has(key) ||
        (acknowledged.current.get(conversation) || 0) >= throughSeq
      )
        return;
      pending.current.add(key);
      api("conversations/read", { conversation, throughSeq })
        .then((value) =>
          acknowledged.current.set(
            conversation,
            Math.max(
              acknowledged.current.get(conversation) || 0,
              value.readSeq,
            ),
          ),
        )
        // A transient disconnect leaves the blue dot intact; the next state
        // update or focus retries without interrupting work with a toast.
        .catch(() => {})
        .finally(() => pending.current.delete(key));
    };
    read();
    const node = scrollArea.current;
    node?.addEventListener("scroll", read);
    window.addEventListener("focus", read);
    document.addEventListener("visibilitychange", read);
    return () => {
      active = false;
      node?.removeEventListener("scroll", read);
      window.removeEventListener("focus", read);
      document.removeEventListener("visibilitychange", read);
    };
  }, [
    conversation,
    completion?.seq,
    completion?.readSeq,
    messages,
    enabled,
    scrollArea,
  ]);
}
