// Mock providers consume executor evidence using the same wire format a model
// receives. Internal waits are explicitly labelled data, not fabricated calls.
export function evidenceMessages(messages) {
  return messages.map((m) => {
    if (
      m.role === "system" &&
      m.content?.startsWith("执行器提供的历史或协调记录。")
    ) {
      try {
        return JSON.parse(m.content.slice(m.content.indexOf("\n") + 1));
      } catch {}
    }
    return m;
  });
}
