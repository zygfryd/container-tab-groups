import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const source = readFileSync(new URL("./background.js", import.meta.url), "utf8");
const A = "firefox-container-1";
const B = "firefox-container-2";

function fixture({
  names = ["Client-A", "Client-B"],
  tabs = [],
  groups = [],
  windows,
  map = {},
  hooks = {},
} = {}) {
  const identities = [A, B].map((cookieStoreId, i) => ({
    cookieStoreId,
    name: names[i],
    color: i ? "blue" : "red",
  }));
  const state = {
    tabs: tabs.map((tab) => ({ windowId: 1, groupId: -1, pinned: false, ...tab })),
    groups: groups.map((group) => ({ windowId: 1, ...group })),
    windows: windows
      ? windows.map((win) => ({ type: "normal", ...win }))
      : [...new Set(tabs.map((tab) => tab.windowId ?? 1))].map((id) => ({
          id,
          type: "normal",
        })),
    storage: { containerGroupMap: structuredClone(map) },
  };
  const event = { addListener() {} };
  const errors = [];
  const warnings = [];
  const groupCalls = [];
  let nextGroupId = 100;
  const browser = {
    storage: {
      local: {
        async get(key) {
          return structuredClone({ [key]: state.storage[key] });
        },
        async set(value) {
          Object.assign(state.storage, structuredClone(value));
        },
      },
    },
    contextualIdentities: {
      async get(id) {
        if (hooks.onContextualIdentityGet) {
          await hooks.onContextualIdentityGet(id, state);
        }
        const identity = identities.find((item) => item.cookieStoreId === id);
        if (!identity) throw new Error("Unknown container");
        return { ...identity };
      },
      onUpdated: event,
      onRemoved: event,
    },
    tabs: {
      async query(query) {
        return state.tabs
          .filter((tab) => Object.entries(query).every(([key, value]) => tab[key] === value))
          .map((tab) => ({ ...tab }));
      },
      async get(id) {
        const tab = state.tabs.find((item) => item.id === id);
        if (!tab) throw new Error("Missing tab");
        return { ...tab };
      },
      async group({ tabIds, groupId, createProperties }) {
        groupCalls.push({ tabIds: [...tabIds], groupId, createProperties });
        if (groupId == null) {
          groupId = nextGroupId++;
          state.groups.push({ id: groupId, windowId: createProperties.windowId });
        }
        const group = state.groups.find((item) => item.id === groupId);
        assert.ok(group, "Target group exists");
        for (const id of tabIds) {
          const tab = state.tabs.find((item) => item.id === id);
          assert.ok(tab, `Tab ${id} exists`);
          assert.equal(tab.windowId, group.windowId, "Must never reparent tabs across windows");
          assert.equal(tab.pinned, false, "Must never group pinned tabs");
          tab.groupId = groupId;
        }
        state.groups = state.groups.filter((item) =>
          state.tabs.some((tab) => tab.groupId === item.id)
        );
        return groupId;
      },
      onCreated: event,
      onUpdated: event,
      onAttached: event,
      onActivated: event,
    },
    tabGroups: {
      async get(id) {
        const group = state.groups.find((item) => item.id === id);
        if (!group) throw new Error("Missing group");
        return { ...group };
      },
      async query({ windowId }) {
        return state.groups.filter((group) => group.windowId === windowId);
      },
      async update(id, changes) {
        const group = state.groups.find((item) => item.id === id);
        assert.ok(group, "Updated group exists");
        Object.assign(group, changes);
      },
      onRemoved: event,
    },
    windows: {
      async get(id) {
        const win = state.windows.find((item) => item.id === id);
        if (!win) throw new Error("Missing window");
        return { ...win };
      },
      async getAll() {
        return state.windows.map((win) => ({ ...win }));
      },
    },
    runtime: { onInstalled: event, onStartup: event, onMessage: event },
    commands: { onCommand: event },
  };
  const context = vm.createContext({
    browser,
    console: {
      log() {},
      warn: (...args) => warnings.push(args),
      error: (...args) => errors.push(args),
    },
    setTimeout,
    clearTimeout,
  });
  vm.runInContext(source, context);
  return {
    ...state,
    state,
    groupCalls,
    warnings,
    async run(code = "regroupAllWindows()") {
      await vm.runInContext(code, context);
      assert.deepEqual(errors, [], "Background operations must succeed");
    },
    groupFor(id) {
      const tab = state.tabs.find((item) => item.id === id);
      return state.groups.find((group) => group.id === tab.groupId);
    },
  };
}

for (const names of [
  ["Client-A", "Client-B"],
  ["Client_A", "Client_B"],
  ["Client", "Client"],
]) {
  test(`keeps containers separate: ${names.join(", ")}`, async () => {
    const f = fixture({
      names,
      tabs: [
        { id: 1, cookieStoreId: B },
        { id: 2, cookieStoreId: A },
      ],
    });
    await f.run("handleSingleTab(1)");
    await f.run("handleSingleTab(2)");
    assert.notEqual(f.groupFor(1).id, f.groupFor(2).id);
    assert.equal(f.groupFor(1).title, names[1]);
    assert.equal(f.groupFor(2).title, names[0]);
  });
}

test("rejects a cached group ID now belonging to another container", async () => {
  const f = fixture({
    tabs: [
      { id: 1, cookieStoreId: B, groupId: 10 },
      { id: 2, cookieStoreId: A },
    ],
    groups: [{ id: 10, title: "Client-B" }],
    map: { [`1::${A}`]: 10, [`1::${B}`]: 10 },
  });
  await f.run("handleSingleTab(2)");
  assert.equal(f.groupFor(1).id, 10);
  assert.equal(f.groupFor(1).title, "Client-B");
  assert.notEqual(f.groupFor(2).id, 10);
  assert.equal(f.state.storage.containerGroupMap[`1::${A}`], f.groupFor(2).id);
});

test("regroup repairs a mixed group and conflicting cached entries", async () => {
  const f = fixture({
    tabs: [
      { id: 1, cookieStoreId: A, groupId: 10 },
      { id: 2, cookieStoreId: B, groupId: 10 },
    ],
    groups: [{ id: 10, title: "Client-B" }],
    map: { [`1::${A}`]: 10, [`1::${B}`]: 10 },
  });
  await f.run();
  assert.notEqual(f.groupFor(1).id, f.groupFor(2).id);
  assert.equal(f.groupFor(1).title, "Client-A");
  assert.equal(f.groupFor(2).title, "Client-B");
  const ids = f.state.tabs.map((tab) => tab.groupId);
  await f.run();
  assert.deepEqual(
    f.state.tabs.map((tab) => tab.groupId),
    ids
  );
});

for (const title of ["Old name", "Client-A ♪"]) {
  test(`recovers a container's group without cache, title: ${title}`, async () => {
    const f = fixture({
      tabs: [
        { id: 1, cookieStoreId: A, groupId: 10 },
        { id: 2, cookieStoreId: A },
      ],
      groups: [{ id: 10, title }],
    });
    await f.run("handleSingleTab(2)");
    assert.equal(f.groupFor(2).id, 10);
    assert.equal(f.groupFor(2).title, "Client-A");
  });
}

test("does not adopt another container's group with a matching title", async () => {
  const f = fixture({
    tabs: [
      { id: 1, cookieStoreId: B, groupId: 10 },
      { id: 2, cookieStoreId: A },
    ],
    groups: [{ id: 10, title: "Client-A" }],
  });
  await f.run("handleSingleTab(2)");
  assert.notEqual(f.groupFor(2).id, 10);
});

test("keeps windows separate and replaces missing or wrong-window cache entries", async () => {
  const f = fixture({
    tabs: [
      { id: 1, cookieStoreId: A, groupId: 10 },
      { id: 2, windowId: 2, cookieStoreId: A },
    ],
    groups: [{ id: 10, title: "Client-A" }],
    map: { [`1::${A}`]: 999, [`2::${A}`]: 10 },
  });
  await f.run();
  assert.equal(f.groupFor(1).id, 10);
  assert.notEqual(f.groupFor(2).id, 10);
  assert.equal(f.groupFor(2).windowId, 2);
});

test("leaves pinned, default and unknown-container tabs alone", async () => {
  const f = fixture({
    tabs: [
      { id: 1, cookieStoreId: A, pinned: true },
      { id: 2, cookieStoreId: "firefox-default" },
      { id: 3, cookieStoreId: "deleted-container" },
      { id: 4 },
    ],
  });
  await f.run();
  assert.ok(f.state.tabs.every((tab) => tab.groupId === -1));
});

test("skips private browsing tabs without warnings", async () => {
  const f = fixture({
    tabs: [{ id: 1, cookieStoreId: "firefox-private" }],
  });
  await f.run();
  await f.run("handleSingleTab(1)");
  assert.equal(f.state.tabs[0].groupId, -1);
  assert.deepEqual(f.warnings, []);
});

test("handleSingleTab skips non-normal windows like popups", async () => {
  const f = fixture({
    windows: [
      { id: 1, type: "normal" },
      { id: 2, type: "popup" },
    ],
    tabs: [
      { id: 1, windowId: 1, cookieStoreId: A },
      { id: 2, windowId: 2, cookieStoreId: A },
    ],
  });
  await f.run("handleSingleTab(2)");
  assert.equal(f.state.tabs.find((t) => t.id === 2).groupId, -1);
  assert.equal(f.groupCalls.length, 0);
});

test("never reparents a tab that moves to another window mid-operation", async () => {
  let moved = false;
  const f = fixture({
    windows: [
      { id: 1, type: "normal" },
      { id: 2, type: "normal" },
    ],
    tabs: [
      { id: 1, windowId: 1, cookieStoreId: A, groupId: 10 },
      { id: 2, windowId: 1, cookieStoreId: A },
    ],
    groups: [{ id: 10, windowId: 1, title: "Client-A" }],
    hooks: {
      onContextualIdentityGet(_id, state) {
        if (!moved) {
          moved = true;
          // Simulate user dragging tab 2 to window 2 before tabs.group() runs.
          state.tabs.find((t) => t.id === 2).windowId = 2;
        }
      },
    },
  });
  await f.run("handleSingleTab(2)");
  assert.equal(f.state.tabs.find((t) => t.id === 2).windowId, 2);
  assert.equal(f.state.tabs.find((t) => t.id === 2).groupId, -1);
  assert.equal(f.groupCalls.length, 0);
});

test("tab closed or pinned mid-regroup does not break grouping remaining bucket tabs", async () => {
  let mutated = false;
  const f = fixture({
    tabs: [
      { id: 1, cookieStoreId: A },
      { id: 2, cookieStoreId: A },
      { id: 3, cookieStoreId: A },
    ],
    hooks: {
      onContextualIdentityGet(_id, state) {
        if (!mutated) {
          mutated = true;
          // Close tab 1 and pin tab 2 mid-regroup.
          state.tabs = state.tabs.filter((t) => t.id !== 1);
          state.tabs.find((t) => t.id === 2).pinned = true;
        }
      },
    },
  });
  await f.run();
  assert.equal(f.state.tabs.find((t) => t.id === 2).groupId, -1);
  assert.equal(f.groupFor(3).title, "Client-A");
});

test("regroup skips redundant tabs.group calls when tabs are already in their group", async () => {
  const f = fixture({
    tabs: [
      { id: 1, cookieStoreId: A, groupId: 10 },
      { id: 2, cookieStoreId: A, groupId: 10 },
    ],
    groups: [{ id: 10, title: "Old name" }],
    map: { [`1::${A}`]: 10 },
  });
  await f.run();
  assert.equal(f.groupCalls.length, 0);
  assert.equal(f.groupFor(1).title, "Client-A");
});
