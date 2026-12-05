const {
  app,
  BrowserWindow,
  Tray,
  Menu,
  nativeImage,
  utilityProcess,
  shell,
  ipcMain,
  dialog,
} = require("electron");
const path = require("node:path");
const fs = require("node:fs");
let win,
  tray,
  engine,
  quitting = false,
  serverUrl,
  restartCount = 0;
if (process.env.XIAOYI_DESKTOP_DATA) {
  fs.mkdirSync(process.env.XIAOYI_DESKTOP_DATA, { recursive: true });
  app.setPath("userData", process.env.XIAOYI_DESKTOP_DATA);
}
if (!app.requestSingleInstanceLock()) app.exit(0);
app.on("second-instance", () => {
  win?.show();
  win?.focus();
});
app.whenReady().then(() => {
  const icon = nativeImage.createFromPath(path.join(__dirname, "icon.png"));
  app.setAppUserModelId("com.xiaoyi.bot");
  win = new BrowserWindow({
    width: 1450,
    height: 960,
    minWidth: 1050,
    minHeight: 720,
    title: "小易 Bot",
    backgroundColor: "#f8f9f6",
    icon,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      autoplayPolicy: "no-user-gesture-required",
      backgroundThrottling: false,
    },
  });
  win.setMenuBarVisibility(false);
  win.on("close", (event) => {
    if (!quitting) {
      event.preventDefault();
      win.hide();
    }
  });
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) shell.openExternal(url);
    return { action: "deny" };
  });
  win.webContents.on("will-navigate", (event, url) => {
    if (serverUrl && new URL(url).origin !== serverUrl) event.preventDefault();
  });
  tray = new Tray(icon.resize({ width: 24, height: 24 }));
  tray.setToolTip("小易 Bot · 后台运行中");
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: "打开小易 Bot", click: () => win.show() },
      {
        label: "登录时启动",
        type: "checkbox",
        checked: app.getLoginItemSettings().openAtLogin,
        click: (item) =>
          app.setLoginItemSettings({ openAtLogin: item.checked }),
      },
      { type: "separator" },
      {
        label: "退出",
        click: () => {
          quitting = true;
          app.quit();
        },
      },
    ]),
  );
  tray.on("click", () => win.show());
  const boot = () => {
    engine = utilityProcess.fork(
      path.join(__dirname, "..", "server", "index.mjs"),
      [],
      {
        env: {
          ...process.env,
          XIAOYI_DATA: path.join(app.getPath("userData"), "data"),
          XIAOYI_PORT: "0",
          XIAOYI_EXECUTION_MODE: "local",
        },
        stdio: "pipe",
        serviceName: "小易 Bot 执行器",
      },
    );
    engine.on("message", (message) => {
      if (message.type === "ready") {
        restartCount = 0;
        serverUrl = message.url;
        win.loadURL(serverUrl);
        win.show();
      }
    });
    engine.stderr?.on("data", (chunk) => {
      console.error(chunk.toString());
      fs.appendFileSync(
        path.join(app.getPath("userData"), "engine.log"),
        chunk,
      );
    });
    engine.on("exit", () => {
      if (!quitting) {
        if (++restartCount > 3) {
          dialog.showErrorBox(
            "小易 Bot 执行器启动失败",
            `请查看运行日志：${path.join(app.getPath("userData"), "engine.log")}`,
          );
          quitting = true;
          app.quit();
        } else setTimeout(boot, 1500);
      }
    });
  };
  ipcMain.handle("desktop-info", (event) => {
    if (event.sender !== win.webContents) throw new Error("Invalid caller");
    return { desktop: true, autoStart: app.getLoginItemSettings().openAtLogin };
  });
  ipcMain.handle("set-autostart", (event, value) => {
    if (event.sender !== win.webContents) throw new Error("Invalid caller");
    app.setLoginItemSettings({ openAtLogin: Boolean(value) });
    return true;
  });
  const assertWorkspaceCaller = (event) => {
    if (
      event.sender !== win.webContents ||
      event.senderFrame !== win.webContents.mainFrame ||
      !serverUrl ||
      new URL(event.senderFrame.url).origin !== serverUrl
    )
      throw new Error("Invalid caller");
  };
  const assertLocalExecution = async () => {
    const bootstrap = await (await fetch(`${serverUrl}/api/bootstrap`)).json();
    const result = await fetch(`${serverUrl}/api/execution`, {
      headers: { Authorization: `Bearer ${bootstrap.token}` },
    });
    if (!result.ok || (await result.json()).mode !== "local")
      throw new Error("当前在云端运行，请输入服务器上的工作目录。");
  };
  ipcMain.handle("choose-workspace", async (event, currentPath) => {
    assertWorkspaceCaller(event);
    await assertLocalExecution();
    const result = await dialog.showOpenDialog(win, {
      title: "选择 Bot 工作区域",
      defaultPath:
        typeof currentPath === "string" && path.isAbsolute(currentPath)
          ? currentPath
          : app.getPath("documents"),
      properties: ["openDirectory", "createDirectory", "dontAddToRecent"],
      buttonLabel: "选择此文件夹",
    });
    return result.canceled ? null : result.filePaths[0] || null;
  });
  ipcMain.handle("open-workspace", async (event) => {
    assertWorkspaceCaller(event);
    await assertLocalExecution();
    const bootstrap = await (await fetch(`${serverUrl}/api/bootstrap`)).json();
    const response = await fetch(`${serverUrl}/api/state`, {
      headers: { Authorization: `Bearer ${bootstrap.token}` },
    });
    if (!response.ok) throw new Error("无法读取工作区域");
    const state = await response.json();
    const error = await shell.openPath(state.settings.workspace);
    if (error) throw new Error(error);
    return true;
  });
  boot();
});
app.on("before-quit", (event) => {
  quitting = true;
  if (engine) {
    event.preventDefault();
    const child = engine;
    engine = null;
    child.postMessage({ type: "shutdown" });
    const timer = setTimeout(() => {
      child.kill();
      app.quit();
    }, 5000);
    child.once("exit", () => {
      clearTimeout(timer);
      app.quit();
    });
  }
});
app.on("window-all-closed", () => {});
