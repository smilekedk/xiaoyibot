export const WEEKDAYS = [
  "周日",
  "周一",
  "周二",
  "周三",
  "周四",
  "周五",
  "周六",
];
export function validateSchedule(schedule) {
  if (
    !["once", "daily", "weekly", "interval", "webhook"].includes(schedule.kind)
  )
    throw new Error("无效的定时类型");
  try {
    new Intl.DateTimeFormat("en", {
      timeZone: schedule.timeZone || "Asia/Shanghai",
    });
  } catch {
    throw new Error("时区无效，请填写 IANA 时区，例如 Asia/Shanghai。");
  }
  if (
    ["daily", "weekly"].includes(schedule.kind) &&
    !/^([01]\d|2[0-3]):[0-5]\d$/.test(schedule.time || "")
  )
    throw new Error("时间应为 HH:mm");
  if (
    schedule.kind === "interval" &&
    (!Number.isInteger(schedule.minutes) ||
      schedule.minutes < 1 ||
      schedule.minutes > 43200)
  )
    throw new Error("间隔应为 1–43200 分钟。");
  if (
    (schedule.kind === "weekly" ||
      (schedule.kind === "interval" && schedule.weekdays !== undefined)) &&
    (!Array.isArray(schedule.weekdays) ||
      !schedule.weekdays.length ||
      schedule.weekdays.some((d) => !Number.isInteger(d) || d < 0 || d > 6))
  )
    throw new Error("请至少选择一个有效的星期。");
  if (
    schedule.kind === "interval" &&
    (schedule.windowStart || schedule.windowEnd)
  ) {
    if (
      ![schedule.windowStart, schedule.windowEnd].every((t) =>
        /^([01]\d|2[0-3]):[0-5]\d$/.test(t || ""),
      ) ||
      schedule.windowStart > schedule.windowEnd
    )
      throw new Error(
        "请填写有效的起止时段；结束不能早于开始，跨天请拆成两条计划。",
      );
  }
  if (
    schedule.kind === "interval" &&
    (schedule.windowStart || schedule.weekdays?.length) &&
    schedule.minutes > 1440
  )
    throw new Error(
      "限定执行日或时段时，间隔不能超过 1440 分钟；更长周期请使用每周计划。",
    );
  if (
    schedule.kind === "once" &&
    (typeof schedule.at !== "string" ||
      !/(Z|[+-]\d{2}:\d{2})$/.test(schedule.at) ||
      !Number.isFinite(Date.parse(schedule.at)))
  )
    throw new Error("请选择有效的一次性执行时间（含时区）。");
}
export function nextSchedule(schedule, after = Date.now()) {
  validateSchedule(schedule);
  if (schedule.kind === "webhook") return null;
  if (schedule.kind === "once")
    return Date.parse(schedule.at) > after ? Date.parse(schedule.at) : null;
  if (
    schedule.kind === "interval" &&
    !schedule.windowStart &&
    !schedule.weekdays?.length
  )
    return after + schedule.minutes * 60000;
  const formatter = new Intl.DateTimeFormat("en-GB", {
    timeZone: schedule.timeZone || "Asia/Shanghai",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    weekday: "short",
  });
  const names = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const start = Math.floor(after / 60000) * 60000 + 60000;
  for (let stamp = start; stamp < start + 8 * 86400000; stamp += 60000) {
    const parts = Object.fromEntries(
      formatter.formatToParts(stamp).map((p) => [p.type, p.value]),
    );
    if (schedule.kind === "interval") {
      const time = `${parts.hour}:${parts.minute}`;
      if (
        schedule.weekdays?.length &&
        !schedule.weekdays.includes(names.indexOf(parts.weekday))
      )
        continue;
      if (
        schedule.windowStart &&
        (time < schedule.windowStart || time > schedule.windowEnd)
      )
        continue;
      const minute = Number(parts.hour) * 60 + Number(parts.minute);
      const startMinute = schedule.windowStart
        ? Number(schedule.windowStart.slice(0, 2)) * 60 +
          Number(schedule.windowStart.slice(3))
        : 0;
      if ((minute - startMinute) % schedule.minutes === 0) return stamp;
      continue;
    }
    if (
      `${parts.hour}:${parts.minute}` === schedule.time &&
      (schedule.kind === "daily" ||
        schedule.weekdays.includes(names.indexOf(parts.weekday)))
    )
      return stamp;
  }
  throw new Error("找不到下一次执行时间。");
}
export function scheduleWithinWindow(schedule, stamp = Date.now()) {
  if (
    schedule.kind !== "interval" ||
    (!schedule.windowStart && !schedule.weekdays?.length)
  )
    return true;
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", {
      timeZone: schedule.timeZone || "Asia/Shanghai",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
      weekday: "short",
    })
      .formatToParts(stamp)
      .map((p) => [p.type, p.value]),
  );
  const time = `${parts.hour}:${parts.minute}`,
    day = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(
      parts.weekday,
    );
  return (
    (!schedule.weekdays?.length || schedule.weekdays.includes(day)) &&
    (!schedule.windowStart ||
      (time >= schedule.windowStart && time <= schedule.windowEnd))
  );
}
export function zonedInput(stamp, timeZone = "Asia/Shanghai") {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    })
      .formatToParts(new Date(stamp))
      .map((p) => [p.type, p.value]),
  );
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}`;
}
export function zonedTimestamp(text, timeZone = "Asia/Shanghai") {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(text))
    throw new Error("请选择日期与时间。");
  const guess = Date.parse(`${text}Z`);
  for (
    let stamp = guess - 16 * 3600000;
    stamp <= guess + 16 * 3600000;
    stamp += 60000
  )
    if (zonedInput(stamp, timeZone) === text)
      return new Date(stamp).toISOString();
  throw new Error("此时区不存在这个时间，请检查夏令时切换或日期。");
}
export function scheduleLabel(s) {
  if (s.kind === "webhook") return "收到 Webhook 事件时";
  if (s.kind === "once")
    return `一次 · ${zonedInput(s.at, s.timeZone).replace("T", " ")}`;
  if (s.kind === "interval")
    return `每 ${s.minutes} 分钟${s.weekdays?.length ? " · " + s.weekdays.map((d) => WEEKDAYS[d]).join("、") : ""}${s.windowStart ? ` · ${s.windowStart}–${s.windowEnd}` : ""} · ${s.timeZone || "Asia/Shanghai"}`;
  return `${s.kind === "weekly" ? (s.weekdays || []).map((d) => WEEKDAYS[d]).join("、") : "每天"} ${s.time} · ${s.timeZone || "Asia/Shanghai"}`;
}
