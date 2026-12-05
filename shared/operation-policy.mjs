export const OPERATION_POLICIES = [
  {
    id: "ask_all",
    label: "全部询问",
    description:
      "文件读取、查询、网页、电脑和终端等外部操作都先授权；内部上下文整理不打断。",
  },
  {
    id: "balanced",
    label: "重要改动询问",
    description:
      "读取、查询和新建文件可进行；删除、移动、覆盖及访问工作区外需要授权。",
  },
  {
    id: "workspace_auto",
    label: "工作区内自动",
    description:
      "工作区内文件操作直接进行，包括覆盖、移动和删除；访问工作区外仍需授权。",
  },
];
export function validOperationPolicy(value) {
  return OPERATION_POLICIES.some((p) => p.id === value);
}
