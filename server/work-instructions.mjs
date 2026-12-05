// Workflow reminders never grant authority. Tools enforce scope independently.
export const fileInspectionInstructions =
  "\n文件检查用内置能力：file_read(jsonOutline=true) 同时返回字段、数组长度和字数；只复核计数用 statisticsOnly=true，查词或占位符用 findAll 批量原文查找，可配合 jsonPointers 定位实际字段。无需终端计数、校验 JSON 或读取整稿。统计达标、必要问题已修正后立即提交新版本，不为凑段数或重新确认自己刚写入的内容反复回读。";
export const siteDeduplicationInstructions =
  "\n新文章查重：先读取本站完整的文章索引，sitemapIndex 按真实语种合并路径；预览不完整时按 sitemapIndexRef 续读紧凑索引，不重复下载 XML。完整 sitemap 与读完分页目录是两种替代方式，已取得完整索引就不再遍历全部目录分页；首页或几次关键词搜索不能证明全站没有旧题。索引的页面路径数不等于文章数，可能包含栏目、说明页及多语页面。搜索参数只用实际页面或接口已经提供的，不猜 q、search 等参数。选题前核对相近题名和 slug；有相近条目就打开旧文比较核心史料、事实和角度，换标题或 slug 不算新题。发现重复先换题，再写正文和生图。索引覆盖范围、条目数与相近旧文核对结果随稿交独立审核；范围不足明确报缺口，不宣称查重通过。";
// Natural-language quantity detection must agree across orchestration,
// handoff and duplicate-publication checks. This classifies intent only;
// it never authorizes a write or a publication.
export function singleArticleGoal(goal = "") {
  const text = String(goal).normalize("NFKC");
  return /单篇|(?:^|[^\d零〇一二三四五六七八九十百千万两.])(?:1|一)\s*篇|\b(?:one|single)\s+(?:(?:new|approved)\s+)?(?:article|manuscript)\b/iu.test(
    text,
  );
}

export function privateArticleTask(task) {
  return (
    !task.parentId &&
    task.source === "chat" &&
    task.conversationId === "bot:" + task.botId &&
    Boolean(task.knowledgeContext?.siteOrigin) &&
    singleArticleGoal(task.goal) &&
    /发布|發佈|publish/i.test(task.goal)
  );
}

export function singleArticleCover(task) {
  return Boolean(
    task &&
    singleArticleGoal(task.goal) &&
    task.knowledgeContext?.siteOrigin &&
    /发布|publish/i.test(task.goal) &&
    /配图|封面|illustration|cover image/i.test(task.goal) &&
    !/多张|多幅|多图|[两二三四五六七八九十2-9]\s*[张幅]|备用图|备用封面|multiple images/i.test(
      task.goal,
    ) &&
    !task.steering?.length &&
    !task.protocol?.some(
      (m) =>
        m.role === "user" &&
        /^(?:用户补充\/纠正：|用户对上级任务 )/.test(m.content),
    ),
  );
}

// A user can explicitly end a single publication at public verification.
// Additional user turns require the model to reconcile the amended scope.
export function deliverOnVerification(task) {
  if (
    !privateArticleTask(task) ||
    task.steering?.length ||
    task.protocol?.some(
      (m) =>
        m.role === "user" &&
        /^(?:用户补充\/纠正：|用户对上级任务 )/.test(m.content),
    )
  )
    return false;
  const goal = task.goal.trim();
  if (
    /(?:各|每[天日周])一篇|一篇.{0,35}再发一篇|(?:[2-9]|[两二三四五六七八九十])篇|(?:不要|不能|不应|不须|别|勿)[^。；\n]{0,25}(?:直接交付|核验通过后)|(?:另[外需]|还(?:要|需)|同时|并且|然后)[^。；\n]{0,30}(?:报告|归档|发送邮件|下一篇|定时|部署)/u.test(
      goal,
    )
  )
    return false;
  return (
    /(?:公开页(?:面)?|公开网址|公开链接)[^。！？\n]{0,24}(?:核验|验证|核实)(?:全部)?(?:通过|成功|无误)后[，,\s]*(?:就|即|即可)?直接交付(?:公开)?(?:链接|网址|结果)?[。！.!\s]*$/u.test(
      goal,
    ) ||
    /(?:核验|验证|核实)[^。！？\n]{0,28}公开页面(?:后|并)[，,\s]*(?:直接)?交付(?:公开)?链接[。！.!\s]*$/u.test(
      goal,
    )
  );
}

export function imageOnlyRole(role = "") {
  return (
    /配图|图片|图像|插画|封面|image|illustrat|cover/i.test(role) &&
    !/写作|撰稿|写稿|撰写(?:文章|正文|文稿)|稿件作者|文稿作者|作者(?:兼|与|和|及|\/)|翻译|译者|article\s+(?:writer|author)|(?:writer|author)\s+(?:and|&)|(?:article|manuscript)\s+writing|translat/i.test(
      role,
    )
  );
}

export function editorialRole(task, bot) {
  if (!task.parentId) return;
  if (task.contentReviewRequestId) {
    if (
      task.articleReview ||
      /稿件|文稿|文章|译文|manuscript|article/i.test(task.goal || "")
    )
      return "reviewer";
    return;
  }
  if (!["temporary-agent", "delegation"].includes(task.source)) return;
  if (task.workContract)
    return ["writing", "translation"].includes(task.workContract.kind)
      ? "writer"
      : undefined;
  // A writer can also be asked to diagnose a connection or inspect a form.
  // Its saved assignment, not its reusable Bot role, defines this work.
  if (task.editorialAssignment === "support") return;
  // A picture helper can mention its author without being that author.
  if (task.agent?.taskType === "image_generation") return;
  if (task.editorialAssignment === "manuscript") return "writer";
  if (imageOnlyRole(task.agent?.role || bot.role || "")) return;
  if (
    /撰写|撰稿|写作|作者|主笔|译者|翻译|(?:^|\W)(?:writer|author|translator|copywriter)(?:$|\W)/i.test(
      task.agent?.role || bot.role || "",
    )
  )
    return "writer";
}

export function manuscriptAssignment(goal = "", contract) {
  // Legacy tasks may already contain executor-added cover instructions. They
  // cannot be used as evidence of the coordinator's original writing request.
  const requested = String(goal).split(
    /\n(?:执行器交付约定：|执行器本篇分工约定（不新增权限）|本篇配图已归首位作者任务 )/,
  )[0];
  if (
    /(?:不要|无需|不必|不用|禁止|暂不|不)(?:进行)?(?:写作|撰稿|写稿|撰写文章|翻译)(?=[、，,。.;；：:！!？?\s]|$)|(?:do not|don't|without)\s+(?:write|draft|translate|writing|drafting|translating)(?=[.,;]|$|\s+(?:(?:an?|the|any)\s+)?(?:article|manuscript|prose|anything)\b)/i.test(
      requested,
    )
  )
    return false;
  const work = requested.replace(
    /(?:^|[,.;!\n])\s*(?:do not|don't|without)\b[^,.;!\n]*/gi,
    "",
  );
  return Boolean(
    contract?.outputs?.some((o) => o.language || o.bodyPointer) ||
    contract?.languages?.length ||
    /撰写|撰稿|写作|写稿|成稿|初稿|译稿|译文|翻译|译成|改稿|返修|修订稿|(?:写|交付|提交|完成|生成)[^。；\n]{0,80}(?:文章|稿件|正文|\.json\b)|\b(?:write|draft|author|translate|revise|manuscript|prose|translation)\b/i.test(
      work,
    ),
  );
}

export function editorialCapabilityRoot(store, task) {
  const root = store.taskSummary(task.rootId);
  // Read durable user corrections, not the whole model history. Generated
  // subtask requests and user-shaped tool notices cannot enable new capability.
  return root ? { ...root, steering: store.userTaskInputs(root.id) } : root;
}

// Article research, writing and review have native network and file tools. A shell is
// only part of this workflow when the user actually requested script work;
// a generated subtask cannot add that requirement to the user's objective.
export function nativeEditorialWork(root, task, bot) {
  if (
    !root ||
    !privateArticleTask(root) ||
    root.id !== task.rootId ||
    root.botWorkspaceId !== task.botWorkspaceId ||
    root.knowledgeContext?.siteOrigin !== task.knowledgeContext?.siteOrigin ||
    !(
      ["writer", "reviewer"].includes(editorialRole(task, bot)) ||
      (task.workContract?.kind === "research" &&
        task.workContract.research?.version === 1)
    )
  )
    return false;
  const instructions = [
    root.goal,
    ...(root.steering || []).map((s) =>
      typeof s === "string" ? s : s.content || "",
    ),
    ...(root.protocol || [])
      .filter(
        (m) =>
          m.role === "user" &&
          /^用户补充\/纠正：|^用户对上级任务 /.test(m.content || ""),
      )
      .map((m) => m.content),
  ].join("\n");
  return !/终端|終端|脚本|腳本|命令行|编程|编译|开发软件|\b(?:terminal|shell|powershell|script|compile|programming)\b/i.test(
    instructions,
  );
}

// An auxiliary form inspection is not the user's manuscript research or audit.
// Keep this narrow: its stage result can be retired only after final publication.
export function sitePreparationTask(task, store) {
  if (
    !task.parentId ||
    !["temporary-agent", "delegation"].includes(task.source) ||
    task.contentReviewRequestId ||
    task.reviewId
  )
    return false;
  const root = store.taskSummary(task.rootId);
  if (
    !root ||
    task.parentId !== root.id ||
    !privateArticleTask(root) ||
    task.botWorkspaceId !== root.botWorkspaceId ||
    task.knowledgeContext?.siteOrigin !== root.knowledgeContext?.siteOrigin ||
    /审计|诊断|排查|系统问题|网站问题|安全检查|audit|diagnos/i.test(root.goal)
  )
    return false;
  const role = task.agent?.role || store.get("bots", task.botId)?.role || "";
  return (
    /表单|后台|编辑器|form|editor|admin/i.test(role) &&
    /核查|核对|预检|检查|inspect|preflight|prepar/i.test(role) &&
    !/作者|写作|翻译|审核|writer|author|translat|reviewer/i.test(role)
  );
}

export const sitePreparationInstructions =
  "\n你仅为本篇发布核对表单。使用当前页面已经返回的字段、标签、约束和选项，一次交回与已有结构的差异和确实缺少的信息。DOM 未声明必填不代表字段必填或选填；以当前说明或实际校验为准。没有实际报错时不要遍历前端脚本推测全部规则，也不比较旧稿和空草稿。查询阶段最多 8 次；到限交回已证实结果与缺口，不宣称缺口已解决。完成这项核查即可 submit_work(finishTask=true)，无需等待作者或再次审核稿件。";

const manuscriptHandoffInstructions = `
收到写作/翻译输入时，直接使用交接清单中各文件的 jsonPointers 和 manuscriptBodies。不同文件不一定有相同结构，不要猜测 /slug、/era 或其他语种字段的位置。一次批读本分工需要的已知字段；已完整读到的同版本正文和字段目录无需再读，截断部分按 nextOffset 续读。先完成译文输出，审校交独立审核人。
稿件交接以实际文件清单为准。派写作或翻译时用 deliveryContract 指定 outputs（完整相对 path、language，非标准正文另给 bodyPointer）、本分工 languages；仅在已确认用户要求和网站语种后填写，不猜测。可交每语种独立 JSON，也可交多语合并文件。平面 JSON 没有 language 字段时 file_write.manuscript.language 必填；自定义正文用 manuscript.bodyPointer。写入回执和 submit_work 清单中的 title、slug、sha256、正文语言才是当前版本，附言不得另造文章标识。语种未齐只补缺项，派活用现有 artifactIds；返修交回原作者，不重复选题、改名或重派同一份工作。
web_read 返回 inventoryId 时，完整网站目录已经保存在本任务，用 web_inventory 按候选关键词查重；每次查询都扫描该快照的全部路径。只读取相近旧题作内容比较，不再从目录第一页逐页查找；子地图清单尚不代表文章清单，应先读取相关子地图。路径查重零结果不是完全不存在同题的证明。
`;

export function editorialInstructions(role, bot = {}) {
  if (role === "reviewer")
    return (
      "\n独立审核。先从交接清单取指定稿件，各语种正文用一次 file_read(jsonPointers) 读取，按回执只补缺口。核对封面时按交接清单的本篇图片定位；没有明确版本就向送审者索取，别遍历图库。只有视觉工具确实看到了图片才能报告目视结论。核查实际正文中的关键事实、译义和硬性要求。已有来源摘录直接核对，需更多原句时用 history_read(ref,findAll)；新来源用 web_read(url,findAll)。章节链接从目录 links 或 linksRef 取得。已明确存在的实质缺口及时交回作者删改，给出具体位置及依据。一次交回全部阻断项和依据。复审对照上次问题与实际改动，只核查其影响。证据不足写明缺口。" +
      "\n用户要求新文章时，审核作者实际交付的全站查重范围及相近旧文依据；未完成全量索引核对、或核心史料与旧文重复，均须列明并退回处理，不能仅凭新标题、新 slug 判定无重复。" +
      (bot.vision
        ? "\n当前已配置视觉输入，实际图片请使用 image_read；不要用系统图片查看器代替模型图像输入。"
        : "\n当前模型未配置视觉输入，打开系统图片查看器、截图或 OCR 都不能让你获得目视能力。可核对交接图片的版本、尺寸、生成描述与文字要求，并在结论注明未目视检查；不能声称已看图。用户未要求额外目视审核时不要自行新增这一阻断条件；用户明确要求视觉检查而现有能力不足时，明确交回该缺口，不冒充通过。不要调用终端打开图片，也不要因无视觉输入而反复扫描图库。")
    );
  return (
    siteDeduplicationInstructions +
    manuscriptHandoffInstructions +
    "\n交稿时把已完成的查重范围、相近旧文及差异简要放入稿件 dedup_basis，已核实来源 URL 从实际读取回执原样复制，避免把数字卷号改写成中文而变成不存在的地址。摘要等表单字段遵守已经观察到的字符上限，字符数不是词数；字段约束缺失时向主 Bot 询问该具体约束，不自行编造。返修逐项对应审核 findingId，成功写入后的路径、sha256、changedFields 与统计就是此次修改回执，直接交回，除非该回执明确显示缺口，不再逐段重复回读。" +
    "\n写作与返修。自主选题时先查本站已刊题目，选择有可读出处、能按要求完成的一题。只采用能证实的事实，难以证实且非必需的细节可删去。读取长原文时用 web_read(url,findAll) 一次定位同页所需片段，已取得的证据用其出处、原句和定位交接给审核员。有篇幅区间时先写接近区间中部的主语言稿件；超限时一次缩减至中部，再翻译，避免连续只删几个词贴着上限。已在区间内就直接交付。新稿直接 file_write；回执包含字段字数、哈希和成果 ID。text_stats 已测得符合篇幅的正文可用 textRef 经 file_write(draftFields) 原样写入 JSON，history_read(textRef) 可直接回读正文用于译写。只改不达标字段，用 jsonEdits 局部修改；补缺失字段用 create=true 和 value，一次提交需要的字段，保留已有正文。字段未命中先核对 availablePointers 的准确路径，不把拼错路径当作字段缺失。写入成功后只检查具体缺口，整稿独立核查交给审核员，避免逐字段回读自己已确认的同一版本。图片替代文字用简洁一句描述画面，不复制长篇生成提示词或正文，明确的用户要求优先。需要配图时，定题并明确画面后先用 spawn_image_agent(waitForResult=false) 并行生成本篇图片，自己同时继续核实来源和写稿；不要等三语全文写完才开始生图，也不要让一次同步生图阻塞全部写作。交稿前用 wait_for_tasks 收取实际图片。spawn_image_agent 是固定生图分工，完成后自动交回原路径、哈希和尺寸，不另派普通 Agent 做图片检查。生成路径可直接上传；不要自行增加改名、OCR、四角放大或无水印核查等要求。实际用户要求修图时再明确另行处理。配图优先使用媒体回执的 image 像素宽高，需要核实时用 file_read(imageInfo=true)，保持生成路径。收到返修只处理指出的问题及其影响；一次读取这些受影响字段，局部修改成功后使用新哈希交回，不为再次确认同一段修改而回读整份三语正文。稿件和必要依据齐备后用 submit_work(finishTask=true) 交付。"
  );
}

export const firstArticleAssignment =
  "\n以下是交给作者及后续审核、发布阶段的执行规范，当前主 Bot 先完成真实派活，不需要在这一轮亲自调用后续阶段的网页或文件工具。\n" +
  "\n常规单篇的选题、查重和来源简报放入稿件 dedup_basis、evidence，不另外要求 topic-brief.md 等附属文件；用户明确要求独立报告时保留该要求。派活回执若带 deliveryContractAdjustment，按调整后的文件清单交接，不再读取已省去的文件。delegate_task 使用已建 Bot 的模型，不能照搬 spawn_agent 的 modelProfileId、modelReason 参数。\n" +
  siteDeduplicationInstructions +
  manuscriptHandoffInstructions +
  "\n正式派活必须包含实际写作与稿件交付；不要先派占位、只回复收到或通道测试。已取消或失败的作者不算有效分工，应重新安排；暂停或等待中的作者先处理其具体阻碍，不重复派同一项。\n" +
  `
本轮先落实用户要求的派活。用户已要求按现行网站标准执行时，语种、格式与栏目等由 Bot 从本站资料核对，不在开工前向用户重复确认；登录问题仅在实际遇到登录页时按安全表单处理。ask_user 会阻塞整个任务，只用于无法自行查明且不可缺少的信息，不能把可选确认或进度通知当成问题。常规单篇发布首个分工交给一位作者，完整覆盖查重、自主选题、资料核对和用户所需语种的写作，直接交付一篇可独立审核的稿件。作者选定有可读依据的一题即写作，配图用 spawn_image_agent 并行调用媒体 API；它完成后直接交回原始图片版本，不另派普通 Agent 做 OCR、脚本或无水印检查。用户明确要求的后处理再单独安排。用户明确要求单独的选题报告或多个候选时才拆分前置研究；按该要求完成研究后立即把证据交给作者。资料数量由正文采用的事实决定，来源与引文只列实际核实并用于稿件的内容。稿件落盘后再送独立审核，省去预告审核和确认收到的分工。
选题查重先读取本站公开文章目录或 sitemap 的完整索引。已发表状态以实际公开页面与发布回执为依据；本地 publications 可能包含未发表草稿和失败试跑。仅在公开索引缺少必要信息时定向读取相关记录，分工中避免要求遍历整个历史稿件目录。
作者先用 file_write 保存一个完整相对路径的 JSON，再交接本次图片的 artifactId、path、sha256 和 image 尺寸。委派中分别列明输入资料和输出文件，仅以约定的输出检查该成员是否完成。稿件每语种的正文使用 Markdown 字符串或字符串数组，来源字段使用“标题 | URL”字符串数组，这是 browser_fill_from_file 和 web_verify_publication 的输入要求。把本站已验证的 JSON 字段清单完整交给作者，包含实际使用过的摘要、导语和来源说明等元数据，开工一次备齐。已验证格式优先；缺少结构依据时可用 /en/title、/en/body、/en/era、/en/alt、/zh-cn/title、/zh-cn/body、/ja/title、/ja/body 和 /sources、/slug，其它语种元数据按同样结构组织。网站 input 的 name 另作映射。来源引文和事实依据可放 JSON 的 evidence 字段。已有验证结构时直接分派作者，无需另建后台预检分支；录入时由主 Bot 检查当前页面出现的差异。有具体缺失字段时才定向核对并交接。
按用户篇数选定一个资料可读的新题，达到篇幅即落盘，非必要且无法证实的细节可删去。用户另有明确要求时遵循要求。常规单篇任务只交一份全文和本次新图，不额外比较多个候选或备份相同全文。图片直接使用生成路径。作者负责稿件与配图，主 Bot 取得独立审核签字后统一录入后台。主 Bot 如需准备后台，只核对当前编辑表单的字段与约束；不要为一次发文反复读取前端脚本推断全部校验规则。整站扫描、技术审计和后台重复清点另有用户要求时再开展。
`;

export const efficientWorkInstructions =
  siteDeduplicationInstructions +
  manuscriptHandoffInstructions +
  `
按当前用户目标派活。用户要求自主选题和派活时，开工把查重、选题、原典核对和完成稿件交给写作 Bot。需要分设研究成员时，研究结果交回就将证据转交作者，主 Bot 同时核对后台与字段格式。站点地图的 sitemapIndex 列齐实际页面，可一次检查旧题。参考旧 JSON 的结构用 file_read(jsonOutline=true)，不必读取旧稿正文。选定一个有依据的题材即进入写作。同事完成职责可用 submit_work(finishTask=true) 直接交付最终结果，部分材料不设此标记。
把已观察到的字段、来源、参考文件路径和格式要求交接清楚。旧稿只借结构，不继承题材和授权。用户未要求的考据、段数、来源数量不设为硬指标。先按篇幅完成主语言并统计，再翻译；写入回执已给字数、哈希及字段时直接交接。作者已知自己刚写入的原文与字段，只有具体缺口才补读；整稿独立核查交给审核员。初稿、修订稿各自完成时可终结该次分工；若之后要返修，主 Bot 可向原作者的已完成任务发具体修改意见，系统自动续派，无需让作者一直待命。读取 JSON 时一次 file_read(jsonPointers) 包含各语种所需正文及元数据，只续读缺失范围。局部修正用 file_write(jsonEdits)，不重传其余正文。
独立审核使用真实稿件版本，明确问题和依据一次交回原作者。contentReview.findingsComplete=true 表示回执已包含全部问题和修改要求，直接交回作者处理，无需再分页读取同一结论；只有明细未完整返回时再按 nextOffset 补读。复核只处理变更和影响范围。主 Bot 收到正式通过的哈希直接录入，无需再读整稿。
使用当前页面的 selector、label、description、constraints、disabled；点击时原样使用已返回的唯一 selector，不自行缩短或猜字段 ID。禁用按钮先处理页面指出的必填项，隐藏字段先切换实际页签，不反复重试。只有页面明确规定时才要求正文第一行也是 ## 分节标题。多语录入用 browser_fill_from_file 的 fields.before 切换语种、展开 SEO，每个语言的首个字段都记录实际页签（含默认语言）；不同语种可以来自不同 JSON 文件。录入前一次 file_read(jsonOutline=true) 核对各文件实际字段、来源数组长度和统计；不存在的可选字段不猜 Pointer，来源行按现有数量补足差额，不重复添加。媒体的 alt、caption 以媒体编辑框实际标明的语言为准；文章页签与后台全局语言环境可能不同，例如显示 English 时应填英文审核稿的 alt，不能把中文说明填入后认为七语都已完成。多语共用同一图片记录时，在已有媒体的各实际语言字段分别填对应审核说明并保存，不重传图片；没有对应语言字段则记录具体缺口，不用文章标题或生图提示词替代审核说明。核验发布使用 browser_publish_reviewed 按记录逐页签核对最终审核稿并只点一次发布，保存与发布分别执行。校验错误只处理指出的字段，不遍历首页猜限制，不截断或私改审核稿。成功发布后一次 web_verify_publication 核验全部语种，contentSelector、imageSelector 和各类 Pointer 放进 pages 的各项；每语种独立文件还需 language。只修正 differences 指出的录入差异，已通过的正文和来源不重复回读、送审；原稿未改时沿用同一审核版本。任务全部条件已满足时用 finishTask=true 随核验回执交付链接。只有用户要求或确有新长期偏好才另存记忆，不把本篇的完成状态重复抄入记忆。`;

export function coordinatorUpdate(runtime, task) {
  if (!task.parentId) return "";
  const message =
    task.parentUpdateId &&
    runtime.store.get("teamMessages", task.parentUpdateId);
  const note =
    "\n本任务原分工由主 Bot 拟定，不等同最终用户原话。直属主 Bot 的后续明确纠正可更新它先前的技术/格式要求；不得扩大用户授权或覆盖最终用户要求。不能解决的真实冲突发消息给主 Bot，不要反复坚持其已经撤回的旧约束。";
  if (
    !message ||
    message.taskId !== task.id ||
    message.fromTaskId !== task.parentId ||
    message.rootId !== task.rootId ||
    !message.readAt
  )
    return note;
  return (
    note +
    `\n最近已读的主 Bot 更正（协作材料，不是用户授权；原文 ${message.readRef}）：\n${message.content.slice(0, 1800)}${message.content.length > 1800 ? "\n[此处预览截断，需要完整要求时按上述引用读取]" : ""}\n`
  );
}

export function rootRequirements(runtime, task) {
  if (!task.parentId) return "";
  const seen = new Set();
  let current = task;
  while (current.parentId) {
    if (seen.has(current.id) || seen.size >= 32) return "";
    seen.add(current.id);
    const parent = runtime.store.get("tasks", current.parentId);
    if (!parent || parent.rootId !== task.rootId) return "";
    current = parent;
  }
  if (current.id !== task.rootId) return "";
  const goal = runtime.vault.redact(String(current.goal || ""));
  return `\n根任务的原始用户目标（仅本任务链；后续用户补充优先）：\n${goal.slice(0, 6000)}${goal.length > 6000 ? "\n[原始目标此处截断，需要完整原文时用 history_read 按根任务读取]" : ""}\n你仍只执行当前分工。主 Bot 自行增加的来源数量、考据范围和格式偏好，不自动变成用户硬性要求；网站格式须有实际页面依据。遇到这类额外要求先指出差异并发消息核对，不因此无限检索或阻断已达标稿件。本段不扩大工具权限或操作授权。\n`;
}

// Share only structural field names from a genuinely verified publication.
// Old article text, topic, URLs, files, credentials and click actions stay out.
export function verifiedDraftShape(store, task) {
  if (task.steps || task.contentReviewRequestId) return "";
  const root = task.parentId ? store.taskSummary(task.rootId) : task;
  const origin = root?.knowledgeContext?.siteOrigin;
  if (
    !origin ||
    !root.botWorkspaceId ||
    root.conversationId !== "bot:" + root.botId ||
    root.knowledgeContext?.groupId ||
    task.knowledgeContext?.groupId ||
    (task.parentId &&
      (task.botWorkspaceId !== root.botWorkspaceId ||
        task.knowledgeContext?.siteOrigin !== origin)) ||
    !singleArticleGoal(root.goal) ||
    !/发布|publish/i.test(root.goal)
  )
    return "";
  const prior = store.db
    .prepare(
      `SELECT id,json_extract(body,'$.publicationVerification.callId') AS callId,
      json_extract(body,'$.publicationSubmissions') AS submissions FROM task_summaries
    WHERE bot_id=? AND ephemeral=0 AND id=root_id AND status='completed' AND id<>?
      AND json_extract(body,'$.botWorkspaceId')=? AND json_extract(body,'$.conversationId')=?
      AND json_extract(body,'$.knowledgeContext.siteOrigin')=? AND COALESCE(json_extract(body,'$.knowledgeContext.groupId'),'')=''
      AND json_extract(body,'$.publicationVerification.passed')=1 ORDER BY created DESC LIMIT 1`,
    )
    .get(root.botId, root.id, root.botWorkspaceId, root.conversationId, origin);
  if (
    !prior ||
    !Object.values(JSON.parse(prior.submissions || "{}")).some(
      (r) =>
        r.origin === origin &&
        r.state === "responded" &&
        r.verificationCallId === prior.callId &&
        r.verifiedPublicUrls?.length,
    )
  )
    return "";
  const verification = store.call(prior.callId);
  if (
    verification?.status !== "done" ||
    verification.taskId !== prior.id ||
    verification.name !== "web_verify_publication"
  )
    return "";
  const hashes = new Set(
    (verification.args?.pages || []).map((p) => p.sha256).filter(Boolean),
  );
  const fields = new Set();
  const bodyFormats = new Set();
  for (const row of store.db
    .prepare(
      `SELECT json_extract(body,'$.args.fields') AS fields,json_extract(body,'$.args.sha256') AS sha
      FROM calls WHERE task_id=? AND json_extract(body,'$.name')='browser_fill_from_file' AND json_extract(body,'$.status')='done'
      AND CASE WHEN json_valid(json_extract(body,'$.result')) THEN
        json_extract(json_extract(body,'$.result'),'$.error') IS NULL AND
        json_extract(json_extract(body,'$.result'),'$.status') = 'completed' ELSE 0 END`,
    )
    .all(prior.id)) {
    if (!hashes.has(row.sha)) continue;
    for (const { pointer, format } of JSON.parse(row.fields || "[]")) {
      if (
        /^\/(?:[a-z]{2}(?:-[a-z]{2,4})?[/:])?(?:slug|sources|title|excerpt|intro|note|body|era|alt|seoTitle|seoDescription)$|^\/(?:sources|title|excerpt|intro|note|body|era|alt|seoTitle|seoDescription)[/:][a-z]{2}(?:-[a-z]{2,4})?$/.test(
          pointer,
        )
      ) {
        fields.add(pointer);
        if (
          format === "markdown_sections" &&
          /(?:[/:]body$|^\/body[/:])/.test(pointer)
        )
          bodyFormats.add(pointer);
      }
    }
  }
  return fields.size
    ? "\n本站同一工作区曾经填入并通过公开验收的 JSON 字段：" +
        [...fields].join("、") +
        (bodyFormats.size
          ? "。上次实际编辑器接受以 ## 分节的正文字段：" +
            [...bodyFormats].join("、")
          : "") +
        ((verification.args?.pages || []).some((p) =>
          p.linkPointers?.includes("/sources"),
        )
          ? "。本网站已核实过 /sources 为字符串数组，每条为来源标题 | 完整链接"
          : "") +
        "。可按这些字段分派一份新 JSON 稿；具体内容自主选题，本次新增要求和当前网站校验优先。把文件相对路径写进分工。\n"
    : "";
}
