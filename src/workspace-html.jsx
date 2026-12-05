import React, { useEffect, useRef, useState } from "react";
import { api } from "./api";
import "./bot-workspaces.css";

export function WorkspaceHtmlPreview({ workspaceId }) {
  const [path, setPath] = useState("index.html"),
    [files, setFiles] = useState([]),
    [width, setWidth] = useState(1100);
  const [frame, setFrame] = useState(null),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [text, setText] = useState("");
  const session = useRef(null),
    mounted = useRef(false),
    inFlight = useRef(false);
  const request = (action, body) =>
    api("workspace-html/" + action, { workspaceId, ...body });
  const close = (id) =>
    id && request("close", { previewId: id }).catch(() => {});
  useEffect(() => {
    mounted.current = true;
    let alive = true;
    request("list", {})
      .then((r) => {
        if (!alive) return;
        setFiles(r.files);
        if (r.files.length)
          setPath((p) =>
            p === "index.html" && !r.files.includes(p) ? r.files[0] : p,
          );
      })
      .catch((e) => {
        if (alive) setError(e.message);
      });
    return () => {
      alive = false;
      mounted.current = false;
      void close(session.current);
      session.current = null;
    };
  }, [workspaceId]);
  async function act(action, extra = {}) {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError("");
    try {
      if (action === "open") {
        await close(session.current);
        session.current = null;
        setFrame(null);
      }
      if (!mounted.current) return;
      const next = await request(
        action,
        action === "open"
          ? { path, width }
          : { previewId: session.current, ...extra },
      );
      if (!mounted.current) {
        void close(next.previewId);
        return;
      }
      session.current = next.previewId;
      setFrame(next);
      if (action === "input") setText("");
    } catch (e) {
      if (mounted.current) setError(e.message);
    } finally {
      inFlight.current = false;
      if (mounted.current) setBusy(false);
    }
  }
  return (
    <div className="workspace-html">
      <p className="form-help">
        选择项目的 HTML 入口。可在预览中点击控件、输入文字，检查桌面或手机布局。
      </p>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void act("open");
        }}
      >
        <label>
          工作区相对路径
          <input
            list="workspace-html-files"
            value={path}
            onChange={(e) => setPath(e.target.value)}
            required
            placeholder="项目/index.html"
          />
        </label>
        <datalist id="workspace-html-files">
          {files.map((f) => (
            <option key={f} value={f} />
          ))}
        </datalist>
        <label>
          视口
          <select
            value={width}
            onChange={(e) => setWidth(Number(e.target.value))}
          >
            <option value={1100}>桌面 · 1100 px</option>
            <option value={390}>手机 · 390 px</option>
          </select>
        </label>
        <button className="primary" disabled={busy || !path.trim()}>
          打开预览
        </button>
      </form>
      {error && <p role="alert">{error}</p>}
      {busy && <p role="status">正在更新预览…</p>}
      {frame && (
        <>
          <img
            src={frame.image}
            alt="本地网页交互预览"
            draggable={false}
            style={{ maxWidth: frame.width }}
            onClick={(e) => {
              const r = e.currentTarget.getBoundingClientRect();
              void act("click", {
                x: Math.floor(((e.clientX - r.left) * frame.width) / r.width),
                y: Math.floor(((e.clientY - r.top) * frame.height) / r.height),
              });
            }}
          />
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void act("input", { text });
            }}
          >
            <label>
              输入到选中的控件
              <input
                value={text}
                maxLength={2000}
                onChange={(e) => setText(e.target.value)}
              />
            </label>
            <button disabled={busy || !text}>输入</button>
            <button
              type="button"
              disabled={busy}
              onClick={() => act("scroll", { delta: -600 })}
            >
              向上
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => act("scroll", { delta: 600 })}
            >
              向下
            </button>
            <button type="button" disabled={busy} onClick={() => act("reload")}>
              刷新页面
            </button>
          </form>
        </>
      )}
    </div>
  );
}
