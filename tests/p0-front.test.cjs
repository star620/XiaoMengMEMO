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
