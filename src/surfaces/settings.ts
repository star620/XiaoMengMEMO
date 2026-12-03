/**
 * 设置（surface=settings）
 *
 * 这里只做三件事：读设置、改设置、立刻存。
 * 没有"保存"按钮——用户是编程小白，改完就应该生效。
 */
import { api } from "../shared/api";
import { mountChrome } from "../shared/chrome";
import { query } from "../shared/dom";
import { icons } from "../shared/icons";
import { subscribe } from "../shared/events";
import { NOTE_COLORS } from "../shared/colors";
import { hideCurrent } from "../shared/window";
import { applyTheme } from "../shared/theme";
import {
  calendarErrorMessage, importScheduleFile, isCalendarRevisionConflict, loadCalendar, saveSemester,
  setCourseReminderEnabled,
} from "../shared/calendar-api";
import { startOfWeek, toYmd } from "../shared/calendar";
import type { Semester } from "../shared/calendar";
import { checkForUpdate } from "../shared/update";
import type { UpdateInfo, UpdateStatus } from "../shared/update";
import type { Settings } from "../shared/types";

/** 版本号由 vite.config.ts 从 package.json 注入，避免两处手改不同步 */
const APP_VERSION = __APP_VERSION__;

export function createSemesterSync(readForm: () => string, fillForm: (semester: Semester | null) => void) {
  let revision = 0;
  let syncedForm = readForm();
  return {
    get revision() { return revision; },
    acceptWrite(written: number, submittedForm?: string) {
      if (written < revision) return;
      revision = written;
      if (submittedForm !== undefined && readForm() === submittedForm) syncedForm = submittedForm;
    },
    async refresh(preserveForm = false) {
      const loaded = await loadCalendar();
      if (loaded.revision < revision) return null;
      revision = loaded.revision;
      if (!preserveForm && readForm() === syncedForm) {
        fillForm(loaded.semester);
        syncedForm = readForm();
      }
      return loaded;
    },
  };
}

export async function mount(root: HTMLElement, _ctx: { noteId: string }): Promise<void> {
  // 无边框窗口：窗口壳负责标题、拖动和最小化/关闭；这里只排设置内容
  const body = mountChrome(root, { surface: "settings" });
  body.innerHTML =
    '<section class="xm-settings">' +
    // 新手引导：第一次用会自动展开；"关于"里可以再看
    '<section class="xm-settings__group" data-guide hidden>' +
    '<h3 class="xm-settings__group-title">新手引导</h3>' +
    '<div class="xm-row"><div class="xm-row__label">点纸面就能写</div></div>' +
    '<div class="xm-row"><div class="xm-row__label">保存</div>' +
    '<kbd class="xm-kbd">Ctrl + S</kbd></div>' +
    '<div class="xm-row"><div class="xm-row__label">长内容</div>' +
    '<span class="xm-keys"><kbd class="xm-kbd">滚轮</kbd></span></div>' +
    '<div class="xm-row"><div class="xm-row__label">搜索便签</div>' +
    '<kbd class="xm-kbd">Ctrl + F</kbd></div>' +
    '<div class="xm-row"><div class="xm-row__label">开始用吧</div>' +
    '<button class="xm-btn xm-btn--primary" type="button" data-act="guide-done">知道了</button></div>' +
    "</section>" +
    '<section class="xm-settings__group">' +
    '<h3 class="xm-settings__group-title">启动与行为</h3>' +
    '<div class="xm-row"><div class="xm-row__label">开机自动启动</div>' +
    '<button class="xm-switch" type="button" role="switch" aria-checked="0" aria-label="开机自动启动" data-act="autostart"></button>' +
    "</div>" +
    '<div class="xm-row"><div class="xm-row__label">勾选音效</div>' +
    '<button class="xm-switch" type="button" role="switch" aria-checked="0" aria-label="勾选音效" data-act="sound"></button>' +
    "</div>" +
    '<div class="xm-row"><div class="xm-row__label">提醒声音</div>' +
    '<button class="xm-switch" type="button" role="switch" aria-checked="0" aria-label="提醒声音" data-act="reminder-sound"></button>' +
    "</div></section>" +
    '<section class="xm-settings__group">' +
    '<h3 class="xm-settings__group-title">外观与新建</h3>' +
    '<div class="xm-row"><div class="xm-row__label">纸色</div>' +
    '<div class="xm-seg" role="group" aria-label="纸色" data-act="theme">' +
    '<button class="xm-seg__item" type="button" data-theme="auto">跟随时间</button>' +
    '<button class="xm-seg__item" type="button" data-theme="day">浅色</button>' +
    '<button class="xm-seg__item" type="button" data-theme="night">深色</button>' +
    "</div></div>" +
    '<div class="xm-row"><div class="xm-row__label">默认配色</div>' +
    '<div class="xm-colors" role="group" aria-label="默认配色" data-act="colors"></div>' +
    "</div>" +
    '<div class="xm-row"><div class="xm-row__label">默认字号</div>' +
    '<div class="xm-seg" role="group" aria-label="默认字号" data-act="scale">' +
    '<button class="xm-seg__item" type="button" data-scale="0.9">小</button>' +
    '<button class="xm-seg__item" type="button" data-scale="1">中</button>' +
    '<button class="xm-seg__item" type="button" data-scale="1.15">大</button>' +
    "</div></div>" +
    '<div class="xm-row"><div class="xm-row__label">识别 Markdown 格式</div>' +
    '<button class="xm-switch" type="button" role="switch" aria-checked="0" aria-label="识别 Markdown 格式" data-act="markdown"></button>' +
    "</div>" +
    '<details class="xm-settings__advanced"><summary>高级</summary>' +
    '<div class="xm-row"><div class="xm-row__label">便签展开动画' +
    "<small>柔光过渡约 0.2 秒。</small></div>" +
    '<div class="xm-seg" role="group" aria-label="便签展开动画" data-act="size-feel">' +
    '<button class="xm-seg__item" type="button" data-feel="snap">直接切换</button>' +
    '<button class="xm-seg__item" type="button" data-feel="veil">柔光</button>' +
    "</div></div></details>" +
    "</section>" +
    '<section class="xm-settings__group">' +
    '<h3 class="xm-settings__group-title">数据</h3>' +
    '<div class="xm-row"><div class="xm-row__label">数据文件夹' +
    "<small>复制走就是备份。</small></div>" +
    '<button class="xm-btn" type="button" data-act="data-folder">' + icons.folder + " 打开</button>" +
    "</div>" +
    '<div class="xm-row"><div class="xm-row__label">导出全部便签' +
    "<small>导出 Markdown 和 json。</small></div>" +
    '<button class="xm-btn" type="button" data-act="export">' + icons.download + " 导出</button>" +
    "</div>" +
    '<div class="xm-row xm-settings__restore"><div class="xm-row__label" id="xm-settings-restore-label">恢复便签' +
    '<small id="xm-settings-restore-hint">只补缺失便签。</small></div>' +
    '<div class="xm-settings__restore-actions" role="group" aria-labelledby="xm-settings-restore-label" aria-describedby="xm-settings-restore-hint">' +
    '<button class="xm-btn" type="button" data-act="import-file">选择备份文件…</button>' +
    '<button class="xm-btn" type="button" data-act="restore-backup" data-confirm="0">使用本机备份</button>' +
    "</div></div>" +
    "</section>" +
    // 课程表：日历窗口的学期 / 课表来源。开学日期必须是周一，后端按周次算第几周。
    '<section class="xm-settings__group" data-calendar-settings>' +
    '<h3 class="xm-settings__group-title">课程表</h3>' +
    '<div class="xm-row"><div class="xm-row__label">学期名称</div>' +
    '<input class="xm-field" type="text" maxlength="30" data-cal="name" placeholder="例如：2026 秋季" autocomplete="off"></div>' +
    '<div class="xm-row"><div class="xm-row__label">开学日期' +
    "<small>必须是周一。</small></div>" +
    '<input class="xm-field" type="date" data-cal="start"></div>' +
    '<div class="xm-row"><div class="xm-row__label">总周数' +
    "<small>1–60 周。</small></div>" +
    '<input class="xm-field" type="number" min="1" max="60" step="1" data-cal="weeks" value="20"></div>' +
    '<div class="xm-row"><div class="xm-row__label">导入课表' +
    "<small>CSV / JSON。</small></div>" +
    '<button class="xm-btn" type="button" data-act="import-schedule">' + icons.download + " 导入课表…</button></div>" +
    '<div class="xm-row"><div class="xm-row__label">当前学期</div>' +
    '<span class="xm-settings__hint" data-cal-status>正在读取…</span></div>' +
    '<div class="xm-row"><div class="xm-row__label">课程提醒<small>开课前 15 分钟提醒，默认关闭。</small></div>' +
    '<button class="xm-switch" type="button" role="switch" aria-checked="0" aria-label="课程提醒" data-act="course-reminder" disabled></button></div>' +
    '<div class="xm-row"><div class="xm-row__label"></div>' +
    '<button class="xm-btn xm-btn--primary" type="button" data-act="save-semester">保存学期</button></div>' +
    "</section>" +
    '<section class="xm-settings__group">' +
    '<h3 class="xm-settings__group-title">快捷键</h3>' +
    '<p class="xm-settings__key-hint">点键帽修改快捷键。</p>' +
    '<div class="xm-row"><div class="xm-row__label">新建便签</div>' +
    // 键帽本身就是按钮：点一下进入"按下新组合"的捕获状态（契约 §12.4）
    '<button class="xm-kbd xm-kbd--edit" type="button" data-hotkey data-hotkey-edit="new" ' +
    'title="点一下，换一个组合" aria-label="新建便签快捷键，点一下修改">Ctrl + Shift + Space</button></div>' +
    '<div class="xm-row"><div class="xm-row__label">打开面板</div>' +
    '<button class="xm-kbd xm-kbd--edit" type="button" data-hotkey data-hotkey-edit="panel" ' +
    'title="点一下，换一个组合" aria-label="打开面板快捷键，点一下修改">Ctrl + Alt + M</button></div>' +
    '<div class="xm-row"><div class="xm-row__label">快速记录</div>' +
    '<button class="xm-kbd xm-kbd--edit" type="button" data-hotkey data-hotkey-edit="quick" ' +
    'title="点一下，换一个组合" aria-label="快速记录快捷键，点一下修改">Ctrl + Alt + Space</button></div>' +
    '<div class="xm-row"><div class="xm-row__label">保存当前便签</div>' +
    '<kbd class="xm-kbd">Ctrl + S</kbd></div>' +
    '<div class="xm-row"><div class="xm-row__label">面板里搜索</div>' +
    '<kbd class="xm-kbd">Ctrl + F</kbd></div>' +
    '<div class="xm-row"><div class="xm-row__label">关闭当前窗口</div>' +
    '<kbd class="xm-kbd">Esc</kbd></div>' +
    "</section>" +
    '<section class="xm-settings__group">' +
    '<h3 class="xm-settings__group-title">关于</h3>' +
    '<div class="xm-row"><div class="xm-row__label">小梦备忘录 · 版本 ' + APP_VERSION +
    "<small>数据只在本机。</small></div></div>" +
    '<div class="xm-row"><div class="xm-row__label">版本更新' +
    "<small data-update-status>启动时自动检查</small></div>" +
    '<button class="xm-btn" type="button" data-act="update">检查更新</button></div>' +
    '<div class="xm-row"><div class="xm-row__label">新手引导</div>' +
    '<button class="xm-btn" type="button" data-act="guide">查看引导</button></div>' +
    '<div class="xm-row"><div class="xm-row__label">面板</div>' +
    '<button class="xm-btn" type="button" data-act="panel">打开面板</button></div>' +
    "</section>" +
    '<div class="xm-toast" data-show="0">已保存</div>' +
    "</section>";

  const settingsEl = query<HTMLElement>(body, ".xm-settings");
  const dotsEl = query<HTMLElement>(body, '[data-act="colors"]');
  const newHotkeyEl = query<HTMLButtonElement>(body, '[data-hotkey-edit="new"]');
  const panelHotkeyEl = query<HTMLButtonElement>(body, '[data-hotkey-edit="panel"]');
  const quickHotkeyEl = query<HTMLButtonElement>(body, '[data-hotkey-edit="quick"]');
  const reminderSoundSwitch = query<HTMLButtonElement>(body, '[data-act="reminder-sound"]');
  const themeSeg = query<HTMLElement>(body, '[data-act="theme"]');
  const guideEl = query<HTMLElement>(body, "[data-guide]");
  const guideBtn = query<HTMLButtonElement>(body, '[data-act="guide"]');
  const toastEl = query<HTMLElement>(body, ".xm-toast");
  const calNameEl = query<HTMLInputElement>(body, '[data-cal="name"]');
  const calStartEl = query<HTMLInputElement>(body, '[data-cal="start"]');
  const calWeeksEl = query<HTMLInputElement>(body, '[data-cal="weeks"]');
  const calStatusEl = query<HTMLElement>(body, "[data-cal-status]");
  const courseReminderSwitch = query<HTMLButtonElement>(body, '[data-act="course-reminder"]');
  const updateStatusEl = query<HTMLElement>(body, "[data-update-status]");
  const updateBtn = query<HTMLButtonElement>(body, '[data-act="update"]');
  const restoreButtons = body.querySelectorAll<HTMLButtonElement>(".xm-settings__restore-actions button");

  // 圆点用 JS 生成，省掉六段重复 HTML
  dotsEl.innerHTML = NOTE_COLORS.map(
    (color) =>
      '<button class="xm-color-dot" type="button" data-color="' +
      color.key +
      '" data-active="0" title="' +
      color.label +
      '" aria-label="' +
      color.label +
      '"></button>',
  ).join("");

  /** 当前设置（读出来之前是 null） */
  let current: Settings | null = null;
  /** 开机自启是系统状态，不在 settings.json 里，单独存一份 */
  let autostart = false;
  /** 新手引导是否展开 */
  let guideOpen = false;
  let toastTimer = 0;
  const semesterFormValue = () => JSON.stringify([calNameEl.value, calStartEl.value, calWeeksEl.value]);
  const semesterSync = createSemesterSync(semesterFormValue, (semester) => {
    calNameEl.value = semester?.name ?? "";
    calStartEl.value = semester?.startDate ?? toYmd(startOfWeek(new Date()));
    calWeeksEl.value = String(semester?.totalWeeks ?? 20);
  });
  /** 浏览器预览里没有真实后端，课程表只读不写 */
  let calendarDemo = true;
  let courseReminderEnabled = false;
  let courseReminderPending = false;
  /** 正在录制哪一颗键帽（null = 没在录制）；此时键帽显示"按下新的组合…" */
  let captureTarget: HTMLButtonElement | null = null;
  /** 当前录制的设置字段 */
  let captureField: "hotkey_new_note" | "hotkey_show_panel" | "hotkey_quick" = "hotkey_new_note";

  function toast(text: string): void {
    toastEl.textContent = text;
    toastEl.dataset.show = "1";
    window.clearTimeout(toastTimer);
    toastTimer = window.setTimeout(() => {
      toastEl.dataset.show = "0";
    }, 1400);
  }

  /** 已发现的新版本；null 表示当前就是最新（或还没查到） */
  let updateInfo: UpdateInfo | null = null;
  let updateChecking = false;

  function renderUpdate(status: UpdateStatus): void {
    if (status.state === "available") {
      updateInfo = status.info;
      updateStatusEl.textContent = "发现 " + status.info.latest;
      updateBtn.textContent = "查看更新";
      updateBtn.dataset.mode = "open";
      return;
    }
    updateInfo = null;
    updateBtn.dataset.mode = "check";
    if (status.state === "latest") {
      updateStatusEl.textContent = "已是最新版本";
      updateBtn.textContent = "检查更新";
    } else {
      updateStatusEl.textContent = "暂时检查不到";
      updateBtn.textContent = "重试";
    }
  }

  /** force=false 用于打开设置时的静默检查；失败不打扰用户 */
  async function runUpdateCheck(force: boolean): Promise<void> {
    if (updateChecking) return;
    updateChecking = true;
    if (force) {
      updateBtn.disabled = true;
      updateStatusEl.textContent = "正在检查…";
    }
    const status = await checkForUpdate({ force });
    updateChecking = false;
    updateBtn.disabled = false;
    // 静默检查失败时保留“启动时自动检查”，不把设置页变成报错现场
    if (!force && status.state === "error") return;
    renderUpdate(status);
    if (!force) return;
    if (status.state === "available") toast("发现新版本 " + status.info.latest);
    else if (status.state === "latest") toast("已经是最新版本");
    else toast(status.message);
  }

  /** 失败原因压缩成一句能看懂的短话（toast 放不下整段报错） */
  function errorBrief(error: unknown): string {
    const raw = error instanceof Error ? error.message : String(error ?? "");
    const text = raw.replace(/\s+/g, " ").trim();
    if (!text) return "再试一次";
    if (/权限|拒绝|denied|access|permission/i.test(text)) return "写不进桌面，检查权限或杀毒软件";
    return text.length > 28 ? text.slice(0, 28) + "…" : text;
  }

  /** 尺寸切换观感：与便签窗口共用同一个 localStorage 键 */
  function readSizeFeel(): "snap" | "veil" {
    try {
      return window.localStorage.getItem("xm.size-feel") === "veil" ? "veil" : "snap";
    } catch {
      return "snap";
    }
  }

  /** 把 current 的状态同步到界面 */
  function sync(): void {
    if (!current) return;

    const autostartSwitch = query<HTMLButtonElement>(body, '[data-act="autostart"]');
    const soundSwitch = query<HTMLButtonElement>(body, '[data-act="sound"]');
    const markdownSwitch = query<HTMLButtonElement>(body, '[data-act="markdown"]');
    autostartSwitch.setAttribute("aria-checked", autostart ? "1" : "0");
    soundSwitch.setAttribute("aria-checked", current.play_sound ? "1" : "0");
    // 老数据没有这些字段时按默认值兜底（和后端默认一致）
    reminderSoundSwitch.setAttribute("aria-checked", current.reminder_sound !== false ? "1" : "0");
    markdownSwitch.setAttribute("aria-checked", current.markdown_enabled !== false ? "1" : "0");

    // 纸色三档：先按设置值高亮，再真正把主题应用到 <html data-theme>
    const mode = current.theme_mode ?? "auto";
    // 只挑纸色那组：字号也是 .xm-seg__item，别把它的高亮清掉
    themeSeg.querySelectorAll<HTMLElement>(".xm-seg__item[data-theme]").forEach((item) => {
      const active = item.dataset.theme === mode;
      item.dataset.active = active ? "1" : "0";
      item.setAttribute("aria-pressed", active ? "true" : "false");
    });
    applyTheme(mode);

    const feel = readSizeFeel();
    body.querySelectorAll<HTMLElement>(".xm-seg__item[data-feel]").forEach((item) => {
      const active = item.dataset.feel === feel;
      item.dataset.active = active ? "1" : "0";
      item.setAttribute("aria-pressed", active ? "true" : "false");
    });

    body.querySelectorAll<HTMLElement>(".xm-color-dot").forEach((dot) => {
      dot.dataset.active = dot.dataset.color === current!.default_color ? "1" : "0";
    });

    body.querySelectorAll<HTMLElement>(".xm-seg__item[data-scale]").forEach((item) => {
      const scale = Number(item.dataset.scale);
      const active = Math.abs(scale - current!.default_font_scale) < 0.001;
      item.dataset.active = active ? "1" : "0";
      item.setAttribute("aria-pressed", active ? "true" : "false");
    });

    // 捕获状态下键帽显示提示语，别被刷新覆盖掉
    if (!captureTarget) {
      newHotkeyEl.textContent = (current.hotkey_new_note || "Ctrl+Shift+Space").replace(/\+/g, " + ");
      panelHotkeyEl.textContent = (current.hotkey_show_panel || "Ctrl+Alt+M").replace(/\+/g, " + ");
      quickHotkeyEl.textContent = (current.hotkey_quick || "Ctrl+Alt+Space").replace(/\+/g, " + ");
    }

    guideEl.hidden = !guideOpen;
    guideBtn.textContent = guideOpen ? "收起引导" : "查看引导";
  }

  /** 保存队列：连续点两下（比如先改配色再改字号）时排队写，避免后一次拿着旧值把前一次覆盖掉 */
  let saveQueue: Promise<void> = Promise.resolve();

  /** 改一项设置：先落到界面上，再排队保存；失败就重新读一遍，不打断用户 */
  function update(patch: Partial<Settings>, message = "已保存"): void {
    if (!current) return;
    // 先更新本地快照并刷新界面：手指还没离开屏幕，圆点/开关就该亮到新位置
    current = { ...current, ...patch };
    sync();
    const payload: Settings = { ...current };
    saveQueue = saveQueue.then(async () => {
      try {
        current = await api.saveSettings(payload);
        sync();
        toast(message);
      } catch (error) {
        console.error("保存设置失败", error);
        toast("保存失败");
        await load();
      }
    });
  }

  async function load(): Promise<void> {
    try {
      const [snapshot, autostartValue] = await Promise.all([api.getSnapshot(), api.getAutostart()]);
      current = snapshot.settings;
      autostart = autostartValue;
      // 开机自启的真实状态以系统为准：对齐一次，避免之后保存别的设置时把自启又改回去
      current.launch_on_startup = autostartValue;
      // 第一次用：直接把引导展开
      guideOpen = !current.first_run_done;
      sync();
    } catch (error) {
      console.error("读取设置失败", error);
      toast("读取失败");
    }
  }

  // ---------- 课程表 ----------
  function setCalStatus(text: string): void {
    calStatusEl.textContent = text;
  }

  /** 表单 → Semester；有任何一项不合法就 toast 并返回 null。 */
  function readSemesterForm(): Semester | null {
    const name = calNameEl.value.trim();
    if (!name) {
      toast("先给学期起个名字");
      calNameEl.focus();
      return null;
    }
    const startDate = calStartEl.value;
    const date = new Date(startDate + "T12:00:00");
    if (!startDate || Number.isNaN(date.getTime())) {
      toast("开学日期还没选");
      calStartEl.focus();
      return null;
    }
    if (date.getDay() !== 1) {
      toast("开学日期要选周一");
      calStartEl.focus();
      return null;
    }
    const totalWeeks = Math.round(Number(calWeeksEl.value));
    if (!Number.isFinite(totalWeeks) || totalWeeks < 1 || totalWeeks > 60) {
      toast("总周数填 1–60");
      calWeeksEl.focus();
      return null;
    }
    return { name, startDate, totalWeeks };
  }

  async function loadSemester(preserveForm = false): Promise<boolean> {
    try {
      const loaded = await semesterSync.refresh(preserveForm);
      if (!loaded) return true;
      calendarDemo = loaded.demo;
      courseReminderEnabled = loaded.courseReminderEnabled;
      courseReminderSwitch.setAttribute("aria-checked", courseReminderEnabled ? "1" : "0");
      courseReminderSwitch.disabled = calendarDemo || courseReminderPending;
      const semester = loaded.semester;
      if (semester) {
        setCalStatus(
          semester.name +
            " · 第 1–" +
            semester.totalWeeks +
            " 周 · " +
            loaded.data.courses.length +
            " 门课",
        );
      } else {
        setCalStatus(calendarDemo ? "浏览器预览：课程表只读" : "还没有设置学期，先填好再保存。");
      }
      return true;
    } catch (error) {
      console.error("读取课程表失败", error);
      setCalStatus("读取失败，稍后再试。");
      return false;
    }
  }

  async function calendarWriteFailed(error: unknown, label: string): Promise<void> {
    const refreshed = await loadSemester(true);
    toast(isCalendarRevisionConflict(error) && refreshed
      ? "日历在别处更新过，已同步，请再试一次"
      : label + "：" + calendarErrorMessage(error));
  }

  async function toggleCourseReminder(): Promise<void> {
    if (calendarDemo || courseReminderPending) return;
    courseReminderPending = true;
    courseReminderSwitch.disabled = true;
    const enabled = !courseReminderEnabled;
    try {
      semesterSync.acceptWrite(await setCourseReminderEnabled(enabled, semesterSync.revision));
      courseReminderEnabled = enabled;
      courseReminderSwitch.setAttribute("aria-checked", enabled ? "1" : "0");
      await loadSemester(true);
    } catch (error) {
      await calendarWriteFailed(error, "课程提醒设置失败");
    } finally {
      courseReminderPending = false;
      courseReminderSwitch.disabled = calendarDemo;
    }
  }

  async function saveSemesterForm(): Promise<void> {
    const semester = readSemesterForm();
    if (!semester) return;
    if (calendarDemo) {
      toast("浏览器预览里只读，桌面版才能保存");
      return;
    }
    const btn = query<HTMLButtonElement>(body, '[data-act="save-semester"]');
    if (btn.disabled) return;
    btn.disabled = true;
    const submittedForm = semesterFormValue();
    try {
      semesterSync.acceptWrite(await saveSemester(semester, semesterSync.revision), submittedForm);
      toast("学期已保存");
      await loadSemester();
    } catch (error) {
      console.error("保存学期失败", error);
      await calendarWriteFailed(error, "保存失败");
    } finally {
      btn.disabled = false;
    }
  }

  async function importSchedule(): Promise<void> {
    const btn = query<HTMLButtonElement>(body, '[data-act="import-schedule"]');
    if (btn.disabled) return;
    btn.disabled = true;
    btn.textContent = "正在导入…";
    try {
      if (!await loadSemester()) return;
      if (calendarDemo) {
        toast("浏览器预览里不能导入，桌面版才可以");
        return;
      }
      const semester = readSemesterForm();
      if (!semester) return;
      const submittedForm = semesterFormValue();
      const result = await importScheduleFile(semesterSync.revision, semester);
      if (!result) return; // 用户取消选文件
      semesterSync.acceptWrite(result.revision, submittedForm);
      toast(
        "导入 " +
          result.added +
          " 门，更新 " +
          result.updated +
          " 门，跳过 " +
          result.skipped +
          " 行",
      );
      await loadSemester();
      if (result.rejected > 0) {
        setCalStatus("有 " + result.rejected + " 行没认出来，检查一下课表格式。");
        if (result.issues[0]) toast(result.issues[0]);
      }
    } catch (error) {
      console.error("导入课表失败", error);
      await calendarWriteFailed(error, "导入失败");
    } finally {
      btn.disabled = false;
      btn.innerHTML = icons.download + " 导入课表…";
    }
  }

  // ---------- 快捷键录制（契约 §12.4） ----------
  /** 把 KeyboardEvent.key 转成 Tauri accelerator 里的主键；不认识的键返回空串 */
  function mainKeyOf(event: KeyboardEvent): string {
    const key = event.key;
    if (key.length === 1) {
      if (/^[a-z]$/i.test(key)) return key.toUpperCase();
      if (/^[0-9]$/.test(key)) return key;
      return "";
    }
    if (/^F([1-9]|1[0-2])$/.test(key)) return key;
    if (key === " " || key === "Spacebar") return "Space";
    if (key === "ArrowUp") return "Up";
    if (key === "ArrowDown") return "Down";
    if (key === "ArrowLeft") return "Left";
    if (key === "ArrowRight") return "Right";
    return "";
  }

  function beginCapture(
    btn: HTMLButtonElement,
    field: "hotkey_new_note" | "hotkey_show_panel" | "hotkey_quick",
  ): void {
    if (!current || captureTarget) return;
    captureTarget = btn;
    captureField = field;
    btn.dataset.capturing = "1";
    btn.textContent = "按下新的组合…";
    btn.focus();
  }

  /** 取消录制：键帽回到当前设置值 */
  function cancelCapture(): void {
    if (captureTarget) delete captureTarget.dataset.capturing;
    captureTarget = null;
    sync();
  }

  /** 保存新组合：失败（比如被系统或其他软件占用）就回滚并给出明确提示 */
  function submitHotkey(accelerator: string): void {
    if (!current) return;
    const payload: Settings = { ...current, [captureField]: accelerator };
    current = payload;
    if (captureTarget) delete captureTarget.dataset.capturing;
    captureTarget = null;
    sync();
    saveQueue = saveQueue.then(async () => {
      try {
        current = await api.saveSettings(payload);
        sync();
        toast("已保存");
      } catch (error) {
        console.error("保存快捷键失败", error);
        // 后端会回滚到旧组合；这里给一句人话，并重新读一遍真实状态
        toast("这个组合被占用了，换一个");
        await load();
      }
    });
  }

  newHotkeyEl.addEventListener("click", (event) => {
    event.preventDefault();
    beginCapture(newHotkeyEl, "hotkey_new_note");
  });
  panelHotkeyEl.addEventListener("click", (event) => {
    event.preventDefault();
    beginCapture(panelHotkeyEl, "hotkey_show_panel");
  });
  quickHotkeyEl.addEventListener("click", (event) => {
    event.preventDefault();
    beginCapture(quickHotkeyEl, "hotkey_quick");
  });
  // 点到别处就放弃录制，不留一个永远"正在等按键"的键帽
  for (const keyEl of [newHotkeyEl, panelHotkeyEl, quickHotkeyEl]) {
    keyEl.addEventListener("blur", () => {
      if (captureTarget === keyEl) cancelCapture();
    });
  }

  // 捕获阶段拦下按键：录制时不能让 Ctrl+S 之类触发别的功能
  document.addEventListener(
    "keydown",
    (event) => {
      if (!captureTarget) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.key === "Escape") {
        cancelCapture();
        return;
      }
      const main = mainKeyOf(event);
      if (!main) return; // 按住 Shift / Ctrl 本身不提交
      const parts: string[] = [];
      if (event.ctrlKey) parts.push("Ctrl");
      if (event.altKey) parts.push("Alt");
      if (event.shiftKey) parts.push("Shift");
      if (event.metaKey) parts.push("Super");
      if (parts.length === 0) {
        toast("要带 Ctrl 或 Alt");
        return;
      }
      parts.push(main);
      submitHotkey(parts.join("+"));
    },
    true,
  );

  // ---------- 事件 ----------
  settingsEl.addEventListener("click", (event) => {
    const target = (event.target as HTMLElement).closest<HTMLElement>("[data-act]");
    if (!target) return;
    const act = target.dataset.act;

    // 六色圆点 / 分段字号：由子元素冒泡上来
    if (act === "colors") {
      const dot = (event.target as HTMLElement).closest<HTMLElement>(".xm-color-dot");
      if (dot?.dataset.color) void update({ default_color: dot.dataset.color });
      return;
    }
    if (act === "scale") {
      const item = (event.target as HTMLElement).closest<HTMLElement>(".xm-seg__item");
      const scale = Number(item?.dataset.scale);
      if (Number.isFinite(scale) && scale > 0) void update({ default_font_scale: scale });
      return;
    }

    if (act === "autostart") {
      void (async () => {
        const next = !autostart;
        try {
          autostart = await api.setAutostart(next);
          // 后端已把 launch_on_startup 写进设置，这里同步本地快照，
          // 否则接下来改别的设置会带着旧值保存，把开机自启又关回去
          if (current) current = { ...current, launch_on_startup: autostart };
          sync();
          toast(autostart ? "已开启自启" : "已关闭自启");
        } catch (error) {
          console.error("设置开机自启失败", error);
          toast("设置失败");
        }
      })();
      return;
    }

    if (act === "sound") {
      void update({ play_sound: !(current?.play_sound ?? true) });
      return;
    }

    if (act === "markdown") {
      const enabled = current?.markdown_enabled ?? true;
      void update({ markdown_enabled: !enabled });
      return;
    }

    if (act === "reminder-sound") {
      // 老数据没这个字段时按默认开启算，点一下变成关闭
      void update({ reminder_sound: !(current?.reminder_sound !== false) });
      return;
    }

    if (act === "size-feel") {
      const item = (event.target as HTMLElement).closest<HTMLElement>(".xm-seg__item");
      const feel = item?.dataset.feel;
      if (feel === "snap" || feel === "veil") {
        try {
          window.localStorage.setItem("xm.size-feel", feel);
        } catch {
          toast("这个开关存不下来");
          return;
        }
        sync();
        toast(feel === "veil" ? "已切到柔光" : "已切到直接跳");
      }
      return;
    }

    if (act === "theme") {
      const item = (event.target as HTMLElement).closest<HTMLElement>(".xm-seg__item");
      const mode = item?.dataset.theme;
      if (mode === "auto" || mode === "day" || mode === "night") {
        void update({ theme_mode: mode });
      }
      return;
    }

    if (act === "data-folder") {
      void (async () => {
        try {
          await api.openDataFolder();
          toast("已打开");
        } catch (error) {
          console.error("打开数据文件夹失败", error);
          toast("打开失败");
        }
      })();
      return;
    }

    if (act === "export") {
      // 导出到桌面：文件写在哪由后端决定，这里只报结果（契约 §13.5）
      const btn = target as HTMLButtonElement;
      void (async () => {
        if (btn.disabled) return;
        btn.disabled = true;
        try {
          await api.exportNotes();
          toast("已导出到桌面");
        } catch (error) {
          console.error("导出便签失败", error);
          toast("导出失败：" + errorBrief(error));
        } finally {
          btn.disabled = false;
        }
      })();
      return;
    }

    if (act === "import-file") {
      // 选文件由后端弹系统对话框；用户取消时返回 null，这里安静收场
      const btn = target as HTMLButtonElement;
      void (async () => {
        if (btn.disabled) return;
        restoreButtons.forEach((button) => { button.disabled = true; });
        btn.textContent = "恢复中…";
        try {
          const result = await api.importNotesFile();
          if (!result) return;
          toast("已恢复 " + result.imported + " 条，跳过 " + result.skipped + " 条");
        } catch (error) {
          console.error("导入备份失败", error);
          toast("恢复失败：" + errorBrief(error));
        } finally {
          restoreButtons.forEach((button) => { button.disabled = false; });
          btn.textContent = "选择备份文件…";
        }
      })();
      return;
    }

    if (act === "restore-backup") {
      // 两步确认：第一次点变成"确认恢复？"，5 秒内再点一次才真恢复（砖红底）
      const btn = target as HTMLButtonElement;
      void (async () => {
        if (btn.disabled) return;
        if (btn.dataset.confirm !== "1") {
          btn.dataset.confirm = "1";
          btn.textContent = "确认替换当前全部便签？";
          window.setTimeout(() => {
            if (btn.isConnected && btn.dataset.confirm === "1") {
              btn.dataset.confirm = "0";
              btn.textContent = "使用本机备份";
            }
          }, 5000);
          return;
        }
        btn.dataset.confirm = "0";
        restoreButtons.forEach((button) => { button.disabled = true; });
        btn.textContent = "正在恢复…";
        try {
          const count = await api.restoreFromBackup();
          toast(count > 0 ? "已恢复 " + count + " 条便签，恢复前数据已归档" : "本机备份没有便签");
        } catch (error) {
          console.error("从备份恢复失败", error);
          const msg = error instanceof Error ? error.message : String(error ?? "");
          toast(msg || "恢复失败，当前便签已保留");
        } finally {
          restoreButtons.forEach((button) => { button.disabled = false; });
          btn.textContent = "使用本机备份";
        }
      })();
      return;
    }

    if (act === "save-semester") {
      void saveSemesterForm();
      return;
    }
    if (act === "course-reminder") {
      void toggleCourseReminder();
      return;
    }
    if (act === "import-schedule") {
      void importSchedule();
      return;
    }
    if (act === "update") {
      if (updateInfo) {
        const version = updateInfo.latest;
        void (async () => {
          try {
            await api.openReleasePage(version);
            toast("已在浏览器打开");
          } catch (error) {
            console.error("打开版本页面失败", error);
            toast("打开浏览器失败");
          }
        })();
      } else {
        void runUpdateCheck(true);
      }
      return;
    }
    if (act === "guide") {
      guideOpen = !guideOpen;
      sync();
      if (guideOpen) guideEl.scrollIntoView({ block: "nearest" });
      return;
    }

    if (act === "guide-done") {
      guideOpen = false;
      void update({ first_run_done: true }, "已保存");
      return;
    }

    if (act === "panel") {
      // 回到面板：设置窗先藏起来，面板由后端唤起（浏览器 mock 里同样可用）
      void (async () => {
        try {
          await api.openPanel();
        } catch (error) {
          console.error("打开面板失败", error);
        }
        await hideCurrent();
      })();
    }
  });

  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") void hideCurrent();
  });

  // 别处改了设置（比如面板），这里跟着刷新
  void subscribe("settings-changed", () => void load());
  window.addEventListener("focus", () => void loadSemester());

  // ---------- 启动 ----------
  await load();
  void loadSemester();
  void runUpdateCheck(false);
  // 设置窗是复用窗口（关掉只是藏起来），上次的滚动位置会留着；
  // 每次打开都从顶上开始，除非正展开着新手引导（那就把引导滚进视野）。
  requestAnimationFrame(() => {
    body.scrollTop = 0;
    if (guideOpen) guideEl.scrollIntoView({ block: "nearest" });
  });
}
