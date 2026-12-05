import React, { Component, Suspense, lazy, useMemo, useState } from "react";

class PanelError extends Component {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    return this.state.failed ? (
      <div role="alert" className="form-help">
        此面板暂时无法加载。重试仍失败时，请保存输入后刷新软件。
        <button type="button" onClick={this.props.retry}>
          重试加载
        </button>
      </div>
    ) : (
      this.props.children
    );
  }
}

// Boundaries belong to individual panels: a delayed settings chunk must not
// unmount the chat/composer or discard a draft.
export function lazyPanel(load, name = "default") {
  return function DeferredPanel(props) {
    const [attempt, setAttempt] = useState(0);
    const Panel = useMemo(
      () => lazy(() => load().then((module) => ({ default: module[name] }))),
      [attempt],
    );
    return (
      <PanelError key={attempt} retry={() => setAttempt((n) => n + 1)}>
        <Suspense
          fallback={
            <div role="status" className="form-help">
              正在加载…
            </div>
          }
        >
          <Panel {...props} />
        </Suspense>
      </PanelError>
    );
  };
}
