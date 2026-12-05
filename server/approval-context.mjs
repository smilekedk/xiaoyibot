import { realpathSync } from "node:fs";
// Capture display context at the request, not from whichever chat/page is open
// when the human later sees it. It never replaces the approval fingerprint.
export function approvalContext(runtime, ctx) {
  return {
    version: 2,
    taskGoal: ctx.task.goal,
    siteOrigin: runtime.knowledge.context(ctx.task).siteOrigin,
    workspace: ctx.approvalWorkspace || realpathSync(runtime.workspace),
    executionMode: runtime.executionMode,
    platform: process.platform,
  };
}
