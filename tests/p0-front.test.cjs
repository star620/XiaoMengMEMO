const { strict: assert } = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const vm = require("node:vm");
const ts = require("typescript");

function load(file, globals = {}, imports = {}) {
  const source = fs.readFileSync(path.join(__dirname, "..", "src", "shared", file), "utf8");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  });
  const exports = {};
  vm.runInNewContext(outputText, {
    exports,
    require: (name) => imports[name],
    ...globals,
  }, { filename: file });
  return exports;
}

class Target {
  listeners = [];
  captured = false;
  isConnected = true;
  classList = { add() {}, remove() {} };
  dataset = {};
  style = {};
  inert = false;
  append() {}
  remove() {}
  addEventListener(name, listener, options) {
    this.listeners.push({ name, listener, signal: options?.signal });
  }
  fire(name, values = {}) {
    const event = { preventDefault() {}, stopImmediatePropagation() {}, ...values };
    for (const { name: type, listener, signal } of this.listeners.slice()) {
      if (type === name && !signal?.aborted) listener(event);
    }
  }
  setPointerCapture() { this.captured = true; }
  hasPointerCapture() { return this.captured; }
  releasePointerCapture() { this.captured = false; }
}

test("批量删除只为确实进入回收站的成功项提供撤销", async () => {
  let trash = [{ id: "already-gone", deleted_at: 10 }];
  const { deleteBatch } = load("../surfaces/panel.ts", {}, {
    "../shared/api": { api: {
      listTrash: async () => trash.slice(),
      deleteNote: async (id) => {
        if (id === "blocked") throw new Error("write failed");
        if (id === "deleted") trash.push({ id, deleted_at: 20 });
      },
    } },
  });
  const result = await deleteBatch(["blocked", "deleted", "already-gone"]);
  assert.deepEqual(Array.from(result.removed), ["deleted"]);
  assert.equal(result.error.message, "write failed");
});

test("快速记录保存中重入保留草稿，打开失败后重试复用便签 ID", async () => {
  const window = new Target();
  const input = new Target();
  input.innerText = "待记录的内容";
  input.focus = () => {};
  const hint = { textContent: "Enter 保存" };
  const save = new Target();
  const close = new Target();
  const root = { querySelector: (selector) => ({
    ".xm-quick__input": input, ".xm-quick__hint": hint,
    '[data-act="save"]': save, '[data-act="close"]': close,
  })[selector] };
  let finishCreate;
  let creations = 0;
  let closes = 0;
  const opened = [];
  const { mount } = load("../surfaces/quick.ts", {
    window, requestAnimationFrame: (callback) => callback(),
    document: { createRange: () => ({ selectNodeContents() {}, collapse() {} }) },
    console: { error() {} },
  }, {
    "../shared/api": { api: {
      getSnapshot: async () => ({ settings: { default_color: "pink" } }),
      createMemoCopy: (seed) => {
        creations++;
        assert.equal(seed.content, "待记录的内容");
        assert.equal(seed.color, "pink");
        return new Promise((resolve) => { finishCreate = () => resolve({ ...seed, id: "persisted" }); });
      },
      openNoteWindow: async (id) => {
        opened.push(id);
        if (opened.length === 1) throw new Error("first show failed");
      },
      closeQuick: async () => { closes++; },
    } },
    "../shared/draft-guard": { installDraftGuard() {} },
    "../shared/window": {},
  });
  window.getSelection = () => null;
  mount(root);
  save.fire("click");
  await new Promise(setImmediate);
  window.fire("xm-quick-open");
  assert.equal(input.innerText, "待记录的内容");
  assert.equal(save.disabled, true);
  save.fire("click");
  assert.equal(creations, 1);
  finishCreate();
  await new Promise(setImmediate);
  assert.equal(save.disabled, false);
  assert.equal(closes, 0);
  window.fire("xm-quick-open");
  save.fire("click");
  await new Promise(setImmediate);
  assert.equal(creations, 1);
  assert.deepEqual(opened, ["persisted", "persisted"]);
  assert.equal(closes, 1);
});

test("编辑旧日历表单的标题不会重新设置后台已投递的提醒", () => {
  const { mergeCalendarEventDraft } = load("calendar.ts");
  const opened = { id: "event", title: "旧标题", date: "2026-12-04", done: false, color: "yellow", remindAt: 60000, note: "旧备注" };
  const current = { ...opened, remindAt: null, note: "另一窗口改过的备注" };
  const saved = mergeCalendarEventDraft(current, opened, { ...opened, title: "新标题" });
  assert.equal(saved.title, "新标题");
  assert.equal(saved.remindAt, null);
  assert.equal(saved.note, current.note);
  assert.equal(mergeCalendarEventDraft(current, opened, { ...opened, remindAt: 120000 }).remindAt, 120000);
});

test("跨窗口落点回执晚于较新快照时不会恢复旧记录", () => {
  const { applyCalendarEventReceipt } = load("calendar.ts");
  const event = { id: "event", date: "2026-12-04", remindAt: null };
  const events = [event];
  assert.equal(applyCalendarEventReceipt(events, 8, {
    revision: 7, event: { ...event, date: "2026-12-03", remindAt: 60000 },
  }), false);
  assert.equal(events[0], event);
  assert.equal(applyCalendarEventReceipt(events, 8, {
    revision: 9, event: { ...event, date: "2026-12-05" },
  }), true);
  assert.equal(events[0].date, "2026-12-05");
});

test("课程提醒通过现有 IPC 切换，日历和便签墙共用的发生规则跳过停课", async () => {
  const calendar = load("calendar.ts");
  const calls = [];
  let revision = 4;
  let enabled = false;
  const { loadCalendar, setCourseReminderEnabled } = load("calendar-api.ts", {}, {
    "./calendar": calendar, "./env": { isTauri: () => true }, "./calendar-mock": {},
    "@tauri-apps/api/core": { invoke: async (command, args) => {
      calls.push(command);
      if (command === "set_course_reminder_enabled") {
        assert.equal(args.request.expected_revision, revision);
        enabled = args.request.enabled;
        return { revision: ++revision, changed: true, value: enabled };
      }
      return {
        today: "2026-11-30", revision, course_reminder_enabled: enabled,
        semester: { name: "秋季", start_date: "2026-11-30", total_weeks: 2 },
        courses: ["cancelled", "active"].map((id) => ({
          id, name: id, day: 1, start_section: 1, end_section: 1, weeks: [1, 2], color: "blue",
        })),
        events: [], cancellations: [{ course_id: "cancelled", date: "2026-11-30" }],
      };
    } },
  });
  const initial = await loadCalendar();
  assert.equal(initial.courseReminderEnabled, false);
  assert.equal(await setCourseReminderEnabled(true, initial.revision), 5);
  const updated = await loadCalendar();
  assert.equal(updated.courseReminderEnabled, true);
  assert.equal(updated.data.cancellations[0].courseId, "cancelled");
  assert.deepEqual(Array.from(calendar.coursesForDate(updated.data, calendar.parseYmd("2026-11-30")), (course) => course.id), ["active"]);
  assert.equal(calendar.coursesForDate(updated.data, calendar.parseYmd("2026-12-07")).length, 2);
  assert.equal(await setCourseReminderEnabled(false, updated.revision), 6);
  assert.equal((await loadCalendar()).courseReminderEnabled, false);
  assert.equal(calls.filter((command) => command === "set_course_reminder_enabled").length, 2);
});

test("复用设置窗同步课表版本，结构化冲突后重试保留表单", async () => {
  let revision = 1;
  let form = "initial";
  const attemptedImports = [];
  const calendarApi = load("calendar-api.ts", {}, {
    "./calendar": load("calendar.ts"), "./env": { isTauri: () => true }, "./calendar-mock": {},
    "@tauri-apps/api/core": { invoke: async (command, args) => {
      if (command === "import_schedule") {
        attemptedImports.push(args.request.expected_revision);
        if (args.request.expected_revision !== revision) {
          throw { code: "conflict", current_revision: revision, message: "请重新读取" };
        }
        return { revision: ++revision, added: 1, updated: 0, skipped: 0, rejected: 0 };
      }
      return {
        revision, today: "2026-11-30", courses: [], events: [],
        semester: { name: "server " + revision, start_date: "2026-11-30", total_weeks: 20 },
      };
    } },
  });
  const { createSemesterSync } = load("../surfaces/settings.ts", { __APP_VERSION__: "0.2.17" }, {
    "../shared/calendar-api": calendarApi,
  });
  const sync = createSemesterSync(() => form, (semester) => { form = semester.name; });
  await sync.refresh();
  assert.equal(form, "server 1");
  form = "unsaved draft";
  revision = 4;
  await sync.refresh(); // 设置窗重新聚焦
  assert.equal(sync.revision, 4);
  assert.equal(form, "unsaved draft");
  revision = 5; // 文件选择期间另一个窗口提交
  await assert.rejects(() => calendarApi.importScheduleFile(sync.revision), calendarApi.isCalendarRevisionConflict);
  await sync.refresh(true);
  assert.equal(form, "unsaved draft");
  const written = await calendarApi.importScheduleFile(sync.revision);
  sync.acceptWrite(written.revision);
  await sync.refresh();
  assert.deepEqual(attemptedImports, [4, 5]);
  assert.equal(sync.revision, 6);
  assert.equal(form, "unsaved draft");
  assert.equal(calendarApi.isCalendarRevisionConflict("revision conflict"), false);
});

test("保存响应到达时保留后来输入的正文，采用未编辑字段的服务器值", () => {
  const { rebaseNoteDraft } = load("note-draft.ts");
  const sent = { id: "sample", title: "", content: "first", color: "yellow", todos: [], items: [] };
  const latest = { ...sent, content: "second" };
  const saved = { ...sent, color: "pink", reminder_at: 5000 };
  const result = rebaseNoteDraft(sent, latest, saved);
  assert.equal(result.draft.content, "second");
  assert.equal(result.base.content, "first");
  assert.equal(result.draft.color, "pink");
  assert.equal(result.draft.reminder_at, 5000);
});

test("Esc 和 pointercancel 不可提交拖放，只有受信任的 pointerup 可以", () => {
  const window = new Target();
  const container = new Target();
  const { installNoteDrag } = load("drag.ts", {
    window, AbortController, document: { createElement: () => new Target(), body: new Target() },
  }, { "./env": { isTauri: () => false }, "@tauri-apps/api/core": {} });
  let drops = 0;
  installNoteDrag(container, {
    start: () => ({ element: container, item: { title: "example" } }),
    drop: () => { drops++; },
  });
  const pointer = { isTrusted: true, isPrimary: true, pointerType: "mouse", button: 0,
    pointerId: 1, clientX: 0, clientY: 0, buttons: 1 };
  const start = () => {
    container.fire("pointerdown", pointer);
    window.fire("pointermove", { ...pointer, clientX: 30 });
    assert.equal(container.captured, true);
  };
  start();
  window.fire("keydown", { key: "Escape" });
  window.fire("pointerup", pointer);
  assert.equal(drops, 0);
  start();
  window.fire("pointercancel", pointer);
  window.fire("pointerup", pointer);
  assert.equal(drops, 0);
  start();
  window.fire("pointerup", { ...pointer, isTrusted: false });
  assert.equal(drops, 0);
  start();
  window.fire("pointerup", pointer);
  assert.equal(drops, 1);
});

test("窗口确认同时传回失败，收到对应释放后才允许继续编辑", async () => {
  const window = new Target();
  const root = new Target();
  const received = [];
  const { installDraftGuard } = load("draft-guard.ts", {
    window, HTMLElement: Target, document: { activeElement: null },
  }, {
    "./env": { isTauri: () => true },
    "@tauri-apps/api/core": { invoke: (command, data) => received.push({ command, data }) },
  });
  installDraftGuard(root, () => { throw "save failed"; });
  window.fire("xm-draft-flush", { detail: 8 });
  await Promise.resolve();
  assert.equal(root.inert, true);
  assert.equal(received[0].command, "acknowledge_draft_flush");
  assert.equal(received[0].data.token, 8);
  assert.equal(received[0].data.error, "save failed");
  window.fire("xm-draft-release", { detail: 7 });
  assert.equal(root.inert, true);
  window.fire("xm-draft-release", { detail: 8 });
  assert.equal(root.inert, false);
});
