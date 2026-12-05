// Waiting for the user, another Bot or a lock is not active execution.
export function taskIsWorking(task) {
  return task?.status === "running" || task?.status === "waiting_media";
}

export function botIsWorking(tasks, botId) {
  return (
    Boolean(botId) &&
    tasks.some((task) => task.botId === botId && taskIsWorking(task))
  );
}

export function hasUnreadCompletion(completion) {
  return (completion?.seq || 0) > (completion?.readSeq || 0);
}
