const base =
  location.port === "5173" ? "http://127.0.0.1:43721" : location.origin;
let token = "";
let route = "";
let authenticating;
async function localToken() {
  if (!authenticating)
    authenticating = (async () => {
      const response = await fetch(`${base}/api/bootstrap`);
      if (!response.ok) throw new Error("本地执行器尚未启动");
      token = (await response.json()).token;
    })().finally(() => {
      authenticating = null;
    });
  await authenticating;
}
export async function executionApi(endpoint = "", body, retry = true) {
  if (!token) await localToken();
  const response = await fetch(
    `${base}/api/execution${endpoint ? `/${endpoint}` : ""}`,
    {
      method: body === undefined ? "GET" : "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    },
  );
  const result = await response.json();
  if (response.status === 401 && retry) {
    await localToken();
    return executionApi(endpoint, body, false);
  }
  if (!response.ok) throw new Error(result.error || "运行模式设置失败");
  return result;
}
export async function connect() {
  await localToken();
  const execution = await executionApi();
  route = `run/${execution.epoch}/`;
}
export async function api(
  endpoint,
  body,
  method = body === undefined ? "GET" : "POST",
  retry = true,
  asBlob = false,
) {
  const requestedRoute = route;
  const response = await fetch(`${base}/api/${requestedRoute}${endpoint}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (response.status === 401 && retry) {
    await connect();
    if (requestedRoute !== route)
      throw new Error("运行环境已变化，请刷新后再操作。");
    return api(endpoint, body, method, false, asBlob);
  }
  if (!response.ok)
    throw new Error((await response.json()).error || "请求失败");
  return asBlob ? response.blob() : response.json();
}
export const artifactUrl = (id, preview = false) =>
  `${base}/api/${route}artifact/${encodeURIComponent(id)}?token=${token}${preview ? "&preview=1" : ""}`;
export const attachmentUrl = (id, preview = false) =>
  `${base}/api/${route}attachment/${encodeURIComponent(id)}?token=${token}${preview ? "&preview=1" : ""}`;
export async function uploadFile(file, conversationId, retry = true) {
  const requestedRoute = route;
  const response = await fetch(
    `${base}/api/${requestedRoute}uploads?conversation=${encodeURIComponent(conversationId)}&name=${encodeURIComponent(file.name)}`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/octet-stream",
      },
      body: file,
    },
  );
  const result = await response.json();
  if (response.status === 401 && retry) {
    await connect();
    if (requestedRoute !== route)
      throw new Error("运行环境已变化，附件没有自动重传，请刷新后核对。");
    return uploadFile(file, conversationId, false);
  }
  if (!response.ok) throw new Error(result.error || "附件上传失败");
  return result;
}
export async function events(onChange, signal) {
  while (!signal.aborted) {
    try {
      const requestedRoute = route;
      const response = await fetch(`${base}/api/${requestedRoute}events`, {
        headers: { Authorization: `Bearer ${token}` },
        signal,
      });
      if (response.status === 401) {
        await connect();
        if (requestedRoute !== route) {
          location.reload();
          return;
        }
        onChange();
        continue;
      }
      if (response.status === 409) {
        location.reload();
        return;
      }
      if (!response.ok) throw new Error("事件连接失败");
      const reader = response.body.getReader();
      while (!signal.aborted) {
        const { done } = await reader.read();
        if (done) break;
        onChange();
      }
    } catch {
      if (signal.aborted) return;
    }
    await new Promise((resolve) => setTimeout(resolve, 1500));
  }
}
