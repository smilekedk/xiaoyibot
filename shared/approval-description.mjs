// Display-only explanations. These never grant permission or classify a shell
// script as safe; the original arguments and execution checks stay authoritative.
const text = (value) => (typeof value === "string" ? value : "");
const unique = (values) => [...new Set(values.filter(Boolean))];
const host = (value) => {
  try {
    return new URL(value).hostname.toLowerCase();
  } catch {
    return "";
  }
};
export function commandTargets(command) {
  const targets = [];
  // Literal excerpts only. A loop, variable, alias or redirection can change
  // what a shell actually does; never invent resolved targets or a read-only
  // classification from a matching keyword.
  for (const match of command.matchAll(/https?:\/\/[^\s'"<>`]+/gi)) {
    targets.push(match[0]);
  }
  // Inspect DNS arguments, not object properties such as $r.IPAddress.
  for (const match of command.matchAll(
    /\b(?:resolve-dnsname|nslookup|dig)(?:\s+-Name)?\s+(?:"([^"]*)"|'([^']*)'|([^\s;|]+))/gi,
  )) {
    const value = match[1] || match[2] || match[3] || "";
    if (
      /^(?:\$\w+\.)?(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,63}$/i.test(
        value,
      )
    )
      targets.push(value);
  }
  return unique(targets);
}

export function describeApproval(approval, state = {}) {
  const args = approval.args || {};
  const context = approval.context || {};
  const task = state.tasks?.find((item) => item.id === approval.taskId);
  // Never consult another task, Bot or group's preferences to guess this site.
  const siteOrigin =
    context.siteOrigin ?? task?.knowledgeContext?.siteOrigin ?? "";
  const goal = context.taskGoal ?? task?.goal ?? "";
  const fields = [],
    warnings = [],
    steps = [];
  const field = (label, value) => {
    const values = (Array.isArray(value) ? value : [value])
      .filter((v) => v !== "" && v != null)
      .map(String);
    if (values.length) fields.push({ label, values });
  };
  let title = "执行一项操作",
    description = "Bot 正在请求使用工具，请核对具体参数。";
  let impact = "无法仅凭工具名称确定影响，请展开完整参数核对。";
  let destinations = [];
  const unverified = approval.name === "terminal_run";
  const targetUrl = context.targetUrl || args.url;
  const filePaths = approval.resolvedPaths?.length
    ? approval.resolvedPaths
    : context.references?.length
      ? context.references.map((entry) => entry.path)
      : [args.path].filter(Boolean);
  const workspace = context.workspace;
  switch (approval.name) {
    case "web_verify_publication":
      title = "核对已发布文章和封面";
      description =
        "读取公开页面和封面，与指定版本的稿件比较。缺少网址或地址返回 404、410 时，会从同站发布回执和站点地图查找候选页面。";
      field(
        "页面",
        (args.pages || []).map((p) => p.url),
      );
      field(
        "站点地图",
        args.sitemapUrl || "地址不存在时读取该站的 /sitemap.xml",
      );
      field(
        "稿件版本",
        (args.pages || []).map((p) => `${p.path} · ${p.sha256}`),
      );
      field(
        "配图版本",
        args.image &&
          [args.image.url || args.image.path, args.image.sha256]
            .filter(Boolean)
            .join(" · "),
      );
      field("工作目录", workspace);
      destinations = [
        ...(args.pages || []).map((p) => host(p.url)),
        ...(args.sitemapUrl ? [host(args.sitemapUrl)] : []),
      ];
      impact =
        "只发送读取请求，不执行网页脚本，不修改稿件或网站。程序会保存核验记录；图片地址以公开页面实际内容为准。";
      break;
    case "web_inspect":
      title = "检查公开网页";
      description =
        "向下列网址发送 GET 请求，读取网页状态、标题、canonical、H1、图片 alt 或站点地图。";
      field("检查网址", args.urls);
      destinations = (args.urls || []).map(host);
      impact =
        "不执行终端脚本，不修改本地文件，不注入账号密码。网站会收到这些访问请求；不会自动遍历全站。";
      break;
    case "terminal_run": {
      const command = text(args.command);
      title = "运行系统命令（可能修改或删除文件）";
      description =
        "将运行下方完整脚本。系统不能确认它只是查询，也不能完整确定脚本实际访问的网站和文件。";
      const excerpts = commandTargets(command);
      field("地址片段（未解析变量，不代表完整访问范围）", excerpts);
      destinations = excerpts.map(
        (value) => host(value) || value.replace(/^\$\w+\./, "").toLowerCase(),
      );
      warnings.push(
        "操作影响未完全核实：Bot 的用途说明不是执行保证，请同时核对完整命令。",
      );
      field(
        "运行位置",
        (context.executionMode || state.runtime?.executionMode) === "cloud"
          ? "云端执行器所在服务器"
          : "本地执行器所在电脑",
      );
      field("开始执行的目录", workspace || "旧请求未记录工作目录");
      impact =
        "命令使用执行器所在系统的当前账号权限，可能创建、修改、移动或删除文件，也可能访问网络。虽然从工作目录启动，仍可能操作这个目录以外的文件。";
      if (/\b(remove-item|del|erase|rm|rmdir|rd)\b/i.test(command))
        warnings.push("命令中出现删除相关指令，请核对要删除的对象。");
      if (/\b(move-item|move|mv)\b/i.test(command))
        warnings.push("命令中出现移动相关指令，请核对来源和目标位置。");
      break;
    }
    case "file_list":
    case "file_read":
    case "submit_content_review":
    case "request_content_review":
    case "image_read":
    case "attachment_read":
      title = approval.name === "file_list" ? "查看文件夹内容" : "读取文件内容";
      description = "读取指定资料，供 Bot 处理当前任务。";
      field(
        approval.resolvedPaths?.length || context.references?.length
          ? "实际文件位置"
          : "文件参数（未记录实际位置）",
        filePaths.length ? filePaths : args.attachmentId,
      );
      impact = "文件内容会提供给 Bot，并可能发送到你配置的模型服务。";
      break;
    case "file_write":
      title = context.overwrites === false ? "新建文件" : "写入文件";
      description = args.jsonEdits?.length
        ? "按已读版本修改指定 JSON 字段；其他字段值保留，JSON 排版可能规范化，批次全部成功才写入。"
        : args.edits?.length
          ? "按已读版本精确替换指定片段；文字不匹配或版本变化时不写入。"
          : context.overwrites === true
            ? "用新内容覆盖这个文件。"
            : "把 Bot 准备的内容保存到指定文件。";
      field(
        approval.resolvedPaths?.length
          ? "实际写入位置"
          : "写入参数（未记录实际位置）",
        filePaths,
      );
      field(
        args.jsonEdits?.length
          ? "JSON 字段修改"
          : args.edits?.length
            ? "局部修改"
            : args.draftFields?.length
              ? "模板长度（填入原文前）"
              : "内容长度",
        args.jsonEdits?.length
          ? args.jsonEdits.map((e) => e.pointer).join("、")
          : args.edits?.length
            ? `${args.edits.length} 处精确替换，完整修改见参数`
            : `${text(args.content).length.toLocaleString("zh-CN")} 字符`,
      );
      impact =
        context.overwrites === false
          ? "将在此位置创建文件，必要时创建父文件夹。"
          : "已有文件内容会被替换；允许前可在详情中核对完整内容。";
      if (args.draftFields?.length) {
        description += " 保存时会把本任务中已统计的原文填入以下模板字段。";
        field(
          "填入原文的字段和记录",
          args.draftFields.map((e) => e.pointer + " ← " + e.textRef).join("\n"),
        );
        if (context.overwrites !== false)
          impact = "已有文件内容会被替换。实际写入包含模板及所列记录的原文。";
      }
      break;
    case "file_delete":
      title = "删除文件";
      description = "删除下面这个文件。";
      field(
        approval.resolvedPaths?.length
          ? "要删除的实际文件"
          : "删除参数（未记录实际位置）",
        filePaths,
      );
      impact =
        "文件会从原位置移出，原件保存在同级恢复目录。任务记录可查看恢复路径，版本变化时会停止删除。";
      break;
    case "file_move":
    case "file_copy":
      title = approval.name === "file_move" ? "移动文件" : "复制文件";
      description = "将文件放到指定的新位置。";
      field(
        approval.resolvedPaths?.[0] ? "从（实际位置）" : "从（原始路径参数）",
        approval.resolvedPaths?.[0] || args.source,
      );
      field(
        approval.resolvedPaths?.[1] ? "到（实际位置）" : "到（原始路径参数）",
        approval.resolvedPaths?.[1] || args.destination,
      );
      impact =
        approval.name === "file_move"
          ? "成功后删除源文件，保留目标文件；不覆盖已有目标。"
          : "保留源文件，创建副本；不覆盖已有目标。";
      break;
    case "browser_preview_html":
      title = "预览工作区 HTML";
      description =
        "在独立浏览器里打开这个文件，加载项目目录内的网页资源，并执行列出的预览动作。";
      field("入口文件", filePaths.length ? filePaths : args.path);
      field(
        "预览动作",
        (args.actions || []).map((a) =>
          [a.kind, a.target].filter(Boolean).join(" "),
        ),
      );
      impact =
        "Bot 可以读取预览中的页面文字和控件。预览会执行本地网页脚本，关闭后清除预览中的输入和网页存储。";
      break;
    case "browser_action": {
      title = "操作网站页面";
      description = "在这个页面按顺序执行以下操作。";
      field(
        "操作所在页面",
        targetUrl || "旧请求未记录网址，请核对标签页和完整参数",
      );
      const verbs = {
        click: "点击",
        check: "勾选",
        uncheck: "取消勾选",
        fill: "填写",
        press: "按键",
        select: "选择",
        upload: "上传文件",
      };
      for (const action of args.actions || []) {
        const target = text(action.target).replace(/^role=[^:]+:/, "");
        const value =
          action.kind === "upload"
            ? context.references?.find((entry) => entry.input === action.value)
                ?.path || `${text(action.value)}（未记录实际位置）`
            : text(action.value);
        steps.push(
          `${verbs[action.kind] || action.kind}：${target}${value ? ` → ${action.kind !== "upload" && value.length > 160 ? value.slice(0, 160) + "…（完整内容见详情）" : value}` : ""}`,
        );
      }
      impact =
        "点击、提交或上传可能发布信息、修改或删除网站数据、发送文件及触发下载。页面脚本还可能向其他地址发送数据，不能仅凭按钮文字确认最终影响。允许保存的下载会写入工作区 downloads 文件夹。";
      break;
    }
    case "browser_open":
    case "web_read":
    case "browser_read":
    case "browser_tabs":
      title = approval.name === "browser_open" ? "打开网页" : "查看网页内容";
      description = "访问页面或读取浏览器当前显示的信息。";
      field(
        approval.name === "browser_open"
          ? "起始网址（页面可能跳转）"
          : "请求网址或当前页面",
        targetUrl || args.pageId || "当前 Bot 的浏览器标签页",
      );
      impact =
        approval.name === "web_read"
          ? "会请求网页并把正文提供给模型。使用 DeepSeek 且允许写入文件时，较长正文还会保存到工作区 research 文件夹；其他正文可存入本地任务历史。网站收到请求后是否修改数据由其服务决定。"
          : "浏览器可能使用这个 Bot 的登录状态，页面脚本可能修改网站数据、跳转到其他地址或触发下载。允许保存的下载会写入工作区 downloads 文件夹。页面资料可能发送给模型服务。";
      break;
    case "web_inventory":
      title = "查询已保存的网站目录";
      description =
        "在当前任务保存的站点地图快照中按网址关键词查找，不会重新访问网站。";
      field("目录编号", args.inventoryId);
      field("关键词", args.query || "分页查看已有目录");
      impact =
        "只读取本地目录快照，并将匹配的网址提供给模型；不会修改网站或文件。";
      break;
    case "web_search":
      title = "搜索网络资料";
      description =
        "先使用配置的搜索服务，结果为空或跑题时，可改用 DuckDuckGo 或维基站点的公开索引。";
      field("搜索内容", args.query);
      impact =
        "查询词会发送给实际使用的搜索来源。配置的服务可能计费，备用公开索引按同一域名权限访问。";
      break;
    case "http_request": {
      const method = text(args.method).toUpperCase();
      title =
        method === "GET"
          ? "向网站发送 GET 请求"
          : method === "DELETE"
            ? "向网站发送删除请求"
            : "向网站提交数据";
      description = `通过 ${method || "HTTP"} 请求访问网站接口。`;
      field("实际网站", targetUrl);
      if (args.connectionId)
        field("使用的连接", context.httpConnectionName || args.connectionId);
      impact =
        method === "GET"
          ? "GET 只是请求方式，不能保证网站只读。服务器可能据此修改或删除数据，返回内容也可能发送给模型服务。"
          : "请求可能新增、修改或删除网站数据；发送的完整内容可在详情中查看。";
      break;
    }
    case "media_generate":
    case "media_refine": {
      const connection = context.media;
      const kind =
        { image: "图片", video: "视频", model3d: "3D 模型" }[
          connection?.kind
        ] || "媒体内容";
      title =
        approval.name === "media_refine" ? "为 3D 模型生成纹理" : `生成${kind}`;
      description = "调用你接入的生成服务，完成后保存到成果区。";
      field("生成服务", connection?.name || args.connectionId || args.jobId);
      field("提交地址", connection?.url || "旧请求未记录服务地址");
      field("模型", connection?.model);
      field("生成要求", connection?.prompt ?? args.prompt);
      field(
        context.references
          ? "参考文件实际位置"
          : "参考文件参数（未记录实际位置）",
        context.references?.map((entry) => entry.path) || args.referencePaths,
      );
      impact =
        "提示词和参考文件会发送给生成服务，并可能产生费用。取消本地任务不一定能撤销服务商已经开始的生成或计费。";
      break;
    }
    case "desktop_click":
    case "desktop_action":
      title =
        approval.name === "desktop_click" ? "点击应用控件" : "向应用输入内容";
      description = "在指定的桌面应用中执行操作。";
      field("目标窗口", context.windowTitle || `进程 ${args.processId}`);
      field("控件", args.name || args.automationId);
      field("输入文字", args.text);
      field("按键", args.keys);
      impact =
        "会影响这个窗口中的实际应用；按键或点击可能保存、提交或删除内容，范围不限于工作区。";
      break;
    case "desktop_windows":
    case "desktop_inspect":
      title = "查看应用窗口";
      description = "读取窗口名称和可操作控件，帮助 Bot 找到目标。";
      field(
        "目标窗口",
        context.windowTitle ||
          (args.processId ? `进程 ${args.processId}` : "当前打开的应用窗口"),
      );
      impact = "窗口信息会提供给 Bot，并可能发送到模型服务。";
      break;
    case "browser_screenshot":
    case "desktop_screenshot":
      title = "保存截图";
      description = "截取指定页面或应用窗口，保存为任务成果。";
      field(
        "截图对象",
        targetUrl ||
          context.windowTitle ||
          args.pageId ||
          `进程 ${args.processId}`,
      );
      impact = "截图会保存到工作区；启用视觉输入时，画面可能发送到模型服务。";
      break;
    case "mcp_call":
      title = "调用接入的应用工具";
      description = "使用你配置并分配给这个 Bot 的外部能力。";
      field("应用服务", context.mcpName || args.serverId);
      field("准备调用", args.tool);
      field(
        context.mcpTransport === "stdio" ? "启动程序" : "服务地址",
        context.mcpTarget || "旧请求未记录地址或程序",
      );
      field("程序参数", context.mcpArguments);
      if (context.mcpTransport === "stdio")
        field("启动目录", workspace || "旧请求未记录工作目录");
      impact =
        context.mcpTransport === "stdio"
          ? "会启动本地程序，它按当前系统账号权限运行。具体影响取决于该工具及参数。"
          : context.mcpTransport === "http"
            ? "调用参数会发送给该服务，可能读取或修改服务中的数据。具体影响取决于该工具及参数。"
            : "外部工具可能启动本地程序或向服务发送参数，并读取或修改数据。旧请求未记录服务类型，请核对完整参数和服务配置。";
      break;
    case "create_bot":
      title = "创建新的 Bot";
      description = "创建可长期使用的新成员。";
      field("Bot 名称", args.name);
      field("职责", args.role);
      field("能力关键词", args.keywords);
      field("工作指令", args.instructions);
      field("模型配置", args.modelProfileId || "继承主 Bot 的已接入模型");
      field(
        "加入群组",
        args.addToGroup === false
          ? "不自动入群"
          : state.groups?.find((group) => group.id === args.groupId)?.name ||
              args.groupId ||
              (task?.conversationId?.startsWith("group:")
                ? state.groups?.find(
                    (group) => `group:${group.id}` === task.conversationId,
                  )?.name
                : "不自动入群"),
      );
      impact =
        args.addToGroup === false ||
        (!args.groupId && !task?.conversationId?.startsWith("group:"))
          ? "新 Bot 将出现在成员列表中。"
          : "新 Bot 将加入所选群，使用为其选择的模型和继承的工具权限。";
      break;
    case "add_bot_to_group":
      title = "邀请 Bot 加入群组";
      description = "把已有的 Bot 加入指定协作群。";
      field(
        "目标群组",
        state.groups?.find(
          (group) =>
            group.id === args.groupId ||
            `group:${group.id}` === (!args.groupId && task?.conversationId),
        )?.name || args.groupId,
      );
      field(
        "邀请的 Bot",
        state.bots?.find((b) => b.id === args.botId)?.name || args.botId,
      );
      impact = "加入后，该 Bot 可以参与本群任务与成果协作。";
      break;
    case "create_group":
      title = "组建协作群";
      description = "创建由当前主 Bot 负责的新群聊。";
      field("群名称", args.name);
      field("共同目标", args.description);
      field(
        "邀请成员",
        (args.botIds || []).map(
          (key) => state.bots?.find((bot) => bot.id === key)?.name || key,
        ),
      );
      impact = "保留原有 Bot 和群；新群创建后仍需明确派活才会执行任务。";
      break;
    case "dissolve_group":
      title = "撤销已结束的群聊";
      description = "群聊停止接收新任务，关联计划暂停。";
      field(
        "群名称",
        state.groups?.find((group) => group.id === args.groupId)?.name ||
          args.groupId,
      );
      field("原因", args.reason);
      impact = "保留 Bot、聊天记录、记忆和成果；仍有未完成任务时不会撤销。";
      break;
  }
  if (targetUrl) destinations.push(host(targetUrl));
  const expected = host(siteOrigin);
  let differentOrigin = false;
  if (!unverified && targetUrl && expected) {
    try {
      differentOrigin =
        new URL(targetUrl).origin !== new URL(siteOrigin).origin;
    } catch {
      /* Keep the exact supplied address visible. */
    }
  }
  const otherHosts = unique(destinations).filter(
    (value) =>
      value &&
      expected &&
      value !== expected &&
      !value.endsWith(`.${expected}`),
  );
  if (differentOrigin)
    warnings.unshift(
      `请核对网站：本任务指定的是 ${siteOrigin}，本次地址的协议、域名或端口与它不同。`,
    );
  else if (otherHosts.length)
    warnings.unshift(
      `请核对网站：本任务指定的是 ${expected}，${unverified ? "脚本中识别到的地址片段" : "下方列出的地址"}与这个域名不一致。`,
    );
  else if (destinations.length && !expected)
    warnings.unshift(
      unverified
        ? "本任务未指定网站范围；上面仅为脚本地址片段，不能确定完整访问范围。"
        : "本任务未指定网站范围，请确认上面列出的实际网站是否正确。",
    );
  if (context.outsideWorkspace)
    warnings.push("本次涉及工作区以外的文件，只授权列出的路径和这一次操作。");
  field("本任务的网站", siteOrigin);
  return {
    unverified,
    expandDetails: unverified,
    title,
    description,
    fields,
    steps,
    impact,
    warnings,
    goal,
    purpose: text(args.purpose),
    policyReason: approval.summary || "",
  };
}
