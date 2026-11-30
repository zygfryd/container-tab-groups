import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const source = readFileSync(new URL("./popup.js", import.meta.url), "utf8");
const EXT_ID = "containers-as-tab-groups@hummusim";

function makeElement(tagName) {
  const el = {
    tagName,
    className: "",
    textContent: "",
    title: "",
    dataset: {},
    style: {},
    attributes: {},
    children: [],
    parentNode: null,
    listeners: new Map(),
    setAttribute(k, v) {
      this.attributes[k] = String(v);
    },
    removeAttribute(k) {
      delete this.attributes[k];
      if (k === "title") this.title = "";
    },
    appendChild(child) {
      child.parentNode = this;
      this.children.push(child);
      return child;
    },
    replaceChildren(...nodes) {
      for (const child of this.children) child.parentNode = null;
      this.children = [];
      for (const node of nodes) this.appendChild(node);
    },
    remove() {
      if (!this.parentNode) return;
      this.parentNode.children = this.parentNode.children.filter((c) => c !== this);
      this.parentNode = null;
    },
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    },
    async click() {
      for (const fn of this.listeners.get("click") || []) {
        await fn();
      }
    },
    querySelector(selector) {
      const match = (node) => {
        if (selector === '[data-action="toggle"]') return node.dataset.action === "toggle";
        if (selector === '[data-action="focus"]') return node.dataset.action === "focus";
        if (selector === ".title") return node.className === "title";
        if (selector === ".container-chip") return node.className === "container-chip";
        return false;
      };
      const stack = [...this.children];
      while (stack.length > 0) {
        const node = stack.shift();
        if (match(node)) return node;
        stack.unshift(...node.children);
      }
      return null;
    },
  };
  return el;
}

function popupFixture({ tabs = [], identities = {}, hooks = {} } = {}) {
  const tracksEl = makeElement("div");
  const regroupBtn = makeElement("button");
  const state = {
    tabs: tabs.map((t) => ({
      windowId: 1,
      cookieStoreId: "firefox-container-1",
      title: "Track",
      audible: false,
      mutedInfo: { muted: false },
      ...t,
    })),
    calls: [],
    closed: false,
  };
  const makeEvent = () => {
    const listeners = [];
    return {
      addListener(fn) {
        listeners.push(fn);
      },
      async emit(...args) {
        for (const fn of listeners) {
          await fn(...args);
        }
      },
    };
  };
  const events = {
    tabsOnUpdated: makeEvent(),
    tabsOnRemoved: makeEvent(),
  };

  const browser = {
    runtime: {
      id: EXT_ID,
      async sendMessage(msg) {
        state.calls.push(["runtime.sendMessage", msg]);
        return { ok: true };
      },
    },
    contextualIdentities: {
      async get(id) {
        if (hooks.onIdentityGet) {
          await hooks.onIdentityGet(id, state, events);
        }
        if (!identities[id]) throw new Error("Unknown container");
        return { cookieStoreId: id, ...identities[id] };
      },
    },
    tabs: {
      async query(query) {
        return state.tabs
          .filter((tab) =>
            Object.entries(query).every(([k, v]) => {
              if (k === "muted") return Boolean(tab.mutedInfo && tab.mutedInfo.muted) === v;
              return tab[k] === v;
            })
          )
          .map((t) => structuredClone(t));
      },
      async get(id) {
        const tab = state.tabs.find((t) => t.id === id);
        if (!tab) throw new Error("Missing tab");
        return structuredClone(tab);
      },
      async update(id, changes) {
        state.calls.push(["tabs.update", id, changes]);
        const tab = state.tabs.find((t) => t.id === id);
        if (!tab) throw new Error("Missing tab");
        if ("muted" in changes) {
          tab.mutedInfo = {
            muted: Boolean(changes.muted),
            reason: "extension",
            extensionId: EXT_ID,
          };
        }
        if ("active" in changes) tab.active = Boolean(changes.active);
        return structuredClone(tab);
      },
      onUpdated: events.tabsOnUpdated,
      onRemoved: events.tabsOnRemoved,
    },
    windows: {
      async update(id, changes) {
        state.calls.push(["windows.update", id, changes]);
        return { id, ...changes };
      },
    },
  };

  const document = {
    getElementById(id) {
      if (id === "tracks") return tracksEl;
      if (id === "regroup") return regroupBtn;
      return null;
    },
    createElement: (tag) => makeElement(tag),
    createElementNS: (_ns, tag) => makeElement(tag),
  };

  const errors = [];
  const context = vm.createContext({
    browser,
    document,
    window: {
      close() {
        state.closed = true;
      },
    },
    console: { log() {}, warn() {}, error: (...args) => errors.push(args) },
    setTimeout: () => 0,
    clearTimeout: () => {},
  });
  vm.runInContext(source, context);

  return {
    state,
    tracksEl,
    events,
    errors,
    async settle() {
      await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual(errors, [], "Popup operations must not log errors");
    },
  };
}

test("concurrent initialRender and onUpdated do not create duplicate rows", async () => {
  let triggered = false;
  const f = popupFixture({
    tabs: [{ id: 1, audible: true, title: "Song A" }],
    identities: { "firefox-container-1": { name: "Work", color: "blue" } },
    hooks: {
      async onIdentityGet(_id, state, events) {
        if (!triggered) {
          triggered = true;
          // Fire onUpdated for the same tab while initialRender is awaiting identity.
          await events.tabsOnUpdated.emit(1, { audible: true }, state.tabs[0]);
        }
      },
    },
  });
  await f.settle();
  const rows = f.tracksEl.children.filter((el) => el.className === "track");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].dataset.tabId, "1");
});

test("tab closed while awaiting container identity does not leave a ghost row", async () => {
  const f = popupFixture({
    tabs: [{ id: 1, audible: true, title: "Closing Song" }],
    identities: { "firefox-container-1": { name: "Work", color: "blue" } },
    hooks: {
      async onIdentityGet(_id, state, events) {
        state.tabs = [];
        await events.tabsOnRemoved.emit(1);
      },
    },
  });
  await f.settle();
  const rows = f.tracksEl.children.filter((el) => el.className === "track");
  assert.equal(rows.length, 0);
  assert.equal(f.tracksEl.children[0].className, "empty");
});

test("stopped unmuted audio keeps Mute button state consistent with toggle action", async () => {
  const f = popupFixture({
    tabs: [{ id: 1, audible: true, mutedInfo: { muted: false }, title: "Podcast" }],
    identities: { "firefox-container-1": { name: "Work", color: "blue" } },
  });
  await f.settle();
  const row = f.tracksEl.children[0];
  const toggleBtn = row.querySelector('[data-action="toggle"]');
  assert.equal(toggleBtn.title, "Mute");

  // Audio stops naturally without muting the tab.
  f.state.tabs[0].audible = false;
  await f.events.tabsOnUpdated.emit(1, { audible: false }, f.state.tabs[0]);
  assert.equal(toggleBtn.title, "Mute");

  // Clicking toggles muted -> true.
  await toggleBtn.click();
  assert.equal(f.state.tabs[0].mutedInfo.muted, true);
});

test("initialRender restores tabs muted by this extension even when audible is false", async () => {
  const f = popupFixture({
    tabs: [
      {
        id: 1,
        audible: false,
        mutedInfo: { muted: true, reason: "extension", extensionId: EXT_ID },
        title: "Muted by us",
      },
      {
        id: 2,
        audible: false,
        mutedInfo: { muted: true, reason: "user" },
        title: "Manually muted silent tab",
      },
    ],
    identities: { "firefox-container-1": { name: "Work", color: "blue" } },
  });
  await f.settle();
  const rows = f.tracksEl.children.filter((el) => el.className === "track");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].dataset.tabId, "1");
  assert.equal(rows[0].querySelector('[data-action="toggle"]').title, "Unmute");
});

test("handleFocus activates the tab before focusing its window", async () => {
  const f = popupFixture({
    tabs: [{ id: 7, windowId: 2, audible: true, title: "Other Window Tab" }],
    identities: { "firefox-container-1": { name: "Work", color: "blue" } },
  });
  await f.settle();
  const focusBtn = f.tracksEl.children[0].querySelector('[data-action="focus"]');
  await focusBtn.click();

  assert.deepEqual(structuredClone(f.state.calls), [
    ["tabs.update", 7, { active: true }],
    ["windows.update", 2, { focused: true }],
  ]);
  assert.equal(f.state.closed, true);
});
