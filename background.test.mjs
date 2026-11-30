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
  const makeEvent = ({ matchFilter } = {}) => {
    const listeners = [];
    return {
      listeners,
      addListener(fn, filter) {
        listeners.push({ fn, filter });
      },
      async emit(...args) {
        let lastResult;
        for (const { fn, filter } of listeners) {
          if (matchFilter && filter && !matchFilter(filter, args)) continue;
          const res = await fn(...args);
          if (res !== undefined) lastResult = res;
        }
        return lastResult;
      },
    };
  };
  const events = {
    contextualIdentitiesOnUpdated: makeEvent(),
    contextualIdentitiesOnRemoved: makeEvent(),
    tabsOnCreated: makeEvent(),
    tabsOnUpdated: makeEvent({
      matchFilter: (filter, [, changeInfo]) =>
        !filter.properties || filter.properties.some((prop) => prop in (changeInfo || {})),
    }),
    tabsOnRemoved: makeEvent(),
    tabsOnDetached: makeEvent(),
    tabsOnAttached: makeEvent(),
    tabsOnActivated: makeEvent(),
    tabGroupsOnUpdated: makeEvent(),
    tabGroupsOnMoved: makeEvent(),
    tabGroupsOnRemoved: makeEvent(),
    windowsOnRemoved: makeEvent(),
    runtimeOnInstalled: makeEvent(),
    runtimeOnStartup: makeEvent(),
    runtimeOnMessage: makeEvent(),
    commandsOnCommand: makeEvent(),
  };
  const timers = new Map();
  let nextTimerId = 1;
  const fakeSetTimeout = (fn) => {
    const id = nextTimerId++;
    timers.set(id, fn);
    return id;
  };
  const fakeClearTimeout = (id) => {
    timers.delete(id);
  };
  const errors = [];
  const warnings = [];
  const groupCalls = [];
  let nextGroupId = 100;
  const sessionStorage = {};
  const extId = "containers-as-tab-groups@hummusim";
  const browser = {
    storage: {
      local: {
        async get(key) {
          return structuredClone({ [key]: state.storage[key] });
        },
        async set(value) {
          Object.assign(state.storage, structuredClone(value));
        },
        async remove(key) {
          delete state.storage[key];
        },
      },
      session: {
        async get(key) {
          return structuredClone({ [key]: sessionStorage[key] });
        },
        async set(value) {
          Object.assign(sessionStorage, structuredClone(value));
        },
        async remove(key) {
          delete sessionStorage[key];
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
      onUpdated: events.contextualIdentitiesOnUpdated,
      onRemoved: events.contextualIdentitiesOnRemoved,
    },
    tabs: {
      async query(query) {
        const focusedWin = state.windows.find((w) => w.focused) || state.windows[0];
        return state.tabs
          .filter((tab) =>
            Object.entries(query).every(([key, value]) => {
              if (key === "muted") return Boolean(tab.mutedInfo && tab.mutedInfo.muted) === value;
              if (key === "lastFocusedWindow") {
                return Boolean(focusedWin && tab.windowId === focusedWin.id) === value;
              }
              return tab[key] === value;
            })
          )
          .map((tab) => structuredClone(tab));
      },
      async get(id) {
        const tab = state.tabs.find((item) => item.id === id);
        if (!tab) throw new Error("Missing tab");
        return structuredClone(tab);
      },
      async update(id, changes) {
        const tab = state.tabs.find((item) => item.id === id);
        if (!tab) throw new Error("Missing tab");
        if ("muted" in changes) {
          tab.mutedInfo = {
            muted: Boolean(changes.muted),
            reason: "extension",
            extensionId: extId,
          };
          if (hooks.onTabMuteChange) {
            hooks.onTabMuteChange(tab, Boolean(changes.muted));
          }
        }
        if ("active" in changes) tab.active = Boolean(changes.active);
        return structuredClone(tab);
      },
      async group({ tabIds, groupId, createProperties }) {
        groupCalls.push({ tabIds: [...tabIds], groupId, createProperties });
        if (groupId == null) {
          groupId = nextGroupId++;
          state.groups.push({ id: groupId, windowId: createProperties.windowId, collapsed: false });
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
      onCreated: events.tabsOnCreated,
      onUpdated: events.tabsOnUpdated,
      onRemoved: events.tabsOnRemoved,
      onDetached: events.tabsOnDetached,
      onAttached: events.tabsOnAttached,
      onActivated: events.tabsOnActivated,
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
      onUpdated: events.tabGroupsOnUpdated,
      onMoved: events.tabGroupsOnMoved,
      onRemoved: events.tabGroupsOnRemoved,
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
      async getLastFocused() {
        const win = state.windows.find((w) => w.focused) || state.windows[0];
        if (!win) throw new Error("No windows");
        return { ...win };
      },
      onRemoved: events.windowsOnRemoved,
    },
    runtime: {
      id: extId,
      onInstalled: events.runtimeOnInstalled,
      onStartup: events.runtimeOnStartup,
      onMessage: events.runtimeOnMessage,
    },
    commands: { onCommand: events.commandsOnCommand },
  };
  const context = vm.createContext({
    browser,
    console: {
      log() {},
      warn: (...args) => warnings.push(args),
      error: (...args) => errors.push(args),
    },
    setTimeout: fakeSetTimeout,
    clearTimeout: fakeClearTimeout,
  });
  vm.runInContext(source, context);
  const drain = async () => {
    await vm.runInContext("opChain", context);
    assert.deepEqual(errors, [], "Background operations must succeed");
  };
  return {
    ...state,
    state,
    browser,
    events,
    groupCalls,
    warnings,
    errors,
    drain,
    async flushTimers() {
      while (timers.size > 0) {
        const batch = [...timers.entries()];
        timers.clear();
        for (const [, fn] of batch) {
          fn();
        }
        await drain();
      }
    },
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

test("regroup leaves mixed manual groups intact while clearing conflicting cached entries", async () => {
  const f = fixture({
    tabs: [
      { id: 1, cookieStoreId: A, groupId: 10 },
      { id: 2, cookieStoreId: B, groupId: 10 },
      { id: 3, cookieStoreId: A },
    ],
    groups: [{ id: 10, title: "Shared Research" }],
    map: { [`1::${A}`]: 10, [`1::${B}`]: 10 },
  });
  await f.run();
  // Existing tabs in the mixed manual group stay in group 10 and are never moved out.
  assert.equal(f.groupFor(1).id, 10);
  assert.equal(f.groupFor(2).id, 10);
  assert.equal(f.groupFor(1).title, "Shared Research");
  // Conflicting cached entries are cleared and the ungrouped container A tab gets its own group.
  assert.notEqual(f.groupFor(3).id, 10);
  assert.equal(f.groupFor(3).title, "Client-A");
  assert.equal(f.state.storage.containerGroupMap[`1::${B}`], undefined);
});

for (const title of ["Client-A", "Client-A ♪"]) {
  test(`recovers a container's default group without cache, title: ${title}`, async () => {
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

test("does not hijack a custom-named manual group containing tabs from the same container", async () => {
  const f = fixture({
    tabs: [
      { id: 1, cookieStoreId: A, groupId: 10 },
      { id: 2, cookieStoreId: A },
    ],
    groups: [{ id: 10, title: "Sprint Planning", color: "purple" }],
  });
  await f.run("handleSingleTab(2)");
  assert.equal(f.groupFor(1).id, 10);
  assert.equal(f.groupFor(1).title, "Sprint Planning");
  assert.equal(f.groupFor(1).color, "purple");
  assert.notEqual(f.groupFor(2).id, 10);
  assert.equal(f.groupFor(2).title, "Client-A");
});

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
    groups: [{ id: 10, title: "Client-A", color: "red" }],
    map: { [`1::${A}`]: 10 },
  });
  await f.run();
  assert.equal(f.groupCalls.length, 0);
  assert.equal(f.groupFor(1).title, "Client-A");
});

test("audible refresh ignores stale cross-session map collision and derives container from tabs", async () => {
  const f = fixture({
    windows: [{ id: 3, type: "normal" }],
    tabs: [{ id: 1, windowId: 3, cookieStoreId: B, groupId: 5, audible: true }],
    groups: [{ id: 5, windowId: 3, title: "Client-B", color: "blue" }],
    // Stale window 1 entry for container A shares groupId 5 and precedes window 3's entry.
    map: { [`1::${A}`]: 5, [`3::${B}`]: 5 },
  });
  await f.run("refreshGroupAudibleStateImpl(5)");
  assert.equal(f.groupFor(1).title, "Client-B ♪");
  assert.equal(f.groupFor(1).color, "blue");
});

test("audible refresh works without cache and toggles ♪ on manual groups while preserving custom titles", async () => {
  const f = fixture({
    tabs: [
      { id: 1, cookieStoreId: A, groupId: 10, audible: true },
      { id: 2, cookieStoreId: "firefox-default", groupId: 20, audible: true },
      { id: 3, cookieStoreId: A, groupId: 30, audible: true },
    ],
    groups: [
      { id: 10, title: "Client-A", color: "red" },
      { id: 20, title: "My Manual Group", color: "grey" },
      { id: 30, title: "Sprint", color: "purple" },
    ],
    map: {},
  });
  await f.run("refreshGroupAudibleStateImpl(10)");
  await f.run("refreshGroupAudibleStateImpl(20)");
  await f.run("refreshGroupAudibleStateImpl(30)");
  assert.equal(f.groupFor(1).title, "Client-A ♪");
  assert.equal(f.groupFor(2).title, "My Manual Group ♪");
  assert.equal(f.groupFor(2).color, "grey");
  assert.equal(f.groupFor(3).title, "Sprint ♪");
  assert.equal(f.groupFor(3).color, "purple");

  // Stopping audio removes " ♪" without clobbering custom names or colors.
  f.state.tabs[1].audible = false;
  f.state.tabs[2].audible = false;
  await f.run("refreshGroupAudibleStateImpl(20)");
  await f.run("refreshGroupAudibleStateImpl(30)");
  assert.equal(f.groupFor(2).title, "My Manual Group");
  assert.equal(f.groupFor(3).title, "Sprint");
  assert.equal(f.groupFor(3).color, "purple");
});

test("contextualIdentities.onUpdated updates only the container's default group, leaving manual groups and stale IDs alone", async () => {
  const f = fixture({
    windows: [{ id: 3, type: "normal" }],
    tabs: [
      { id: 1, windowId: 3, cookieStoreId: A, groupId: 10 },
      { id: 2, windowId: 3, cookieStoreId: B, groupId: 5 },
      { id: 3, windowId: 3, cookieStoreId: A, groupId: 20 },
    ],
    groups: [
      { id: 10, windowId: 3, title: "Client-A", color: "red" },
      { id: 5, windowId: 3, title: "Client-B", color: "blue" },
      { id: 20, windowId: 3, title: "Sprint Planning", color: "purple" },
    ],
    // Stale window 1 entry claims container A owns groupId 5 (now belonging to B);
    // startup regroup recovers window 3's default group 10 without touching group 20.
    map: { [`1::${A}`]: 5 },
  });
  await f.run();
  await f.events.contextualIdentitiesOnUpdated.emit({
    contextualIdentity: { cookieStoreId: A, name: "Renamed-A", color: "green" },
  });
  await f.drain();
  assert.equal(f.groupFor(1).title, "Renamed-A");
  assert.equal(f.groupFor(1).color, "green");
  assert.equal(f.groupFor(2).title, "Client-B");
  assert.equal(f.groupFor(2).color, "blue");
  assert.equal(f.groupFor(3).title, "Sprint Planning");
  assert.equal(f.groupFor(3).color, "purple");
});

test("regroup and windows.onRemoved prune stale closed-window map entries", async () => {
  const f = fixture({
    windows: [{ id: 2, type: "normal" }],
    tabs: [{ id: 1, windowId: 2, cookieStoreId: A, groupId: 10 }],
    groups: [{ id: 10, windowId: 2, title: "Client-A" }],
    map: { [`1::${A}`]: 5, [`2::${A}`]: 10 },
  });
  await f.run();
  assert.deepEqual(f.state.storage.containerGroupMap, { [`2::${A}`]: 10 });

  await f.events.windowsOnRemoved.emit(2);
  await f.drain();
  assert.deepEqual(f.state.storage.containerGroupMap, {});
});

test("reset-cache message clears containerGroupMap under the lock", async () => {
  const f = fixture({
    tabs: [{ id: 1, cookieStoreId: A, groupId: 10 }],
    groups: [{ id: 10, title: "Client-A" }],
    map: { [`1::${A}`]: 10 },
  });
  const res = await f.events.runtimeOnMessage.emit({ type: "reset-cache" });
  await f.drain();
  assert.equal(res.ok, true);
  assert.equal(f.state.storage.containerGroupMap, undefined);
});

test("closing the last audible tab removes the ♪ suffix from its group", async () => {
  const f = fixture({
    tabs: [
      { id: 1, cookieStoreId: A, groupId: 10, audible: false },
      { id: 2, cookieStoreId: A, groupId: 10, audible: true },
    ],
    groups: [{ id: 10, title: "Client-A ♪", color: "red" }],
  });
  f.state.tabs = f.state.tabs.filter((t) => t.id !== 2);
  await f.events.tabsOnRemoved.emit(2, { windowId: 1, isWindowClosing: false });
  await f.flushTimers();
  assert.equal(f.groupFor(1).title, "Client-A");
});

test("closing one of two audible tabs keeps the ♪ suffix", async () => {
  const f = fixture({
    tabs: [
      { id: 1, cookieStoreId: A, groupId: 10, audible: true },
      { id: 2, cookieStoreId: A, groupId: 10, audible: true },
    ],
    groups: [{ id: 10, title: "Client-A ♪", color: "red" }],
  });
  f.state.tabs = f.state.tabs.filter((t) => t.id !== 2);
  await f.events.tabsOnRemoved.emit(2, { windowId: 1, isWindowClosing: false });
  await f.flushTimers();
  assert.equal(f.groupFor(1).title, "Client-A ♪");
});

test("detaching an audible tab to another window clears ♪ on the source window group", async () => {
  const f = fixture({
    windows: [
      { id: 1, type: "normal" },
      { id: 2, type: "normal" },
    ],
    tabs: [
      { id: 1, windowId: 1, cookieStoreId: A, groupId: 10, audible: false },
      { id: 2, windowId: 2, cookieStoreId: A, groupId: -1, audible: true },
    ],
    groups: [{ id: 10, windowId: 1, title: "Client-A ♪", color: "red" }],
  });
  await f.events.tabsOnDetached.emit(2, { oldWindowId: 1, oldPosition: 1 });
  await f.flushTimers();
  assert.equal(f.groupFor(1).title, "Client-A");
});

test("pinning or ungrouping an audible tab clears ♪ from its former group", async () => {
  const f = fixture({
    tabs: [
      { id: 1, cookieStoreId: A, groupId: 10, audible: false },
      { id: 2, cookieStoreId: A, groupId: -1, pinned: true, audible: true },
      { id: 3, cookieStoreId: B, groupId: 20, audible: false },
      { id: 4, cookieStoreId: B, groupId: -1, audible: true },
    ],
    groups: [
      { id: 10, title: "Client-A ♪", color: "red" },
      { id: 20, title: "Client-B ♪", color: "blue" },
    ],
  });
  await f.events.tabsOnUpdated.emit(2, { pinned: true }, f.state.tabs[1]);
  await f.events.tabsOnUpdated.emit(4, { groupId: -1 }, f.state.tabs[3]);
  await f.flushTimers();
  assert.equal(f.groupFor(1).title, "Client-A");
  assert.equal(f.groupFor(3).title, "Client-B");
});

test("toggle-mute unmutes the previously muted background tab even when audible clears on mute", async () => {
  const f = fixture({
    tabs: [
      { id: 1, cookieStoreId: A, active: true, audible: false, mutedInfo: { muted: false } },
      { id: 2, cookieStoreId: B, active: false, audible: true, mutedInfo: { muted: false } },
    ],
    hooks: {
      onTabMuteChange(tab, muted) {
        // Firefox clears `audible` when a playing tab is muted.
        tab.audible = !muted;
      },
    },
  });
  await f.run("toggleMuteOnAudibleTab()");
  assert.equal(f.state.tabs.find((t) => t.id === 2).mutedInfo.muted, true);
  assert.equal(f.state.tabs.find((t) => t.id === 1).mutedInfo.muted, false);

  // Second press must unmute tab 2 rather than muting the active silent tab 1.
  await f.run("toggleMuteOnAudibleTab()");
  assert.equal(f.state.tabs.find((t) => t.id === 2).mutedInfo.muted, false);
  assert.equal(f.state.tabs.find((t) => t.id === 1).mutedInfo.muted, false);
});

test("toggle-mute prioritizes an unmuted audible tab over an already-muted audible tab", async () => {
  const f = fixture({
    tabs: [
      { id: 1, cookieStoreId: A, audible: true, mutedInfo: { muted: true } },
      { id: 2, cookieStoreId: B, audible: true, mutedInfo: { muted: false } },
    ],
  });
  await f.run("toggleMuteOnAudibleTab()");
  assert.equal(f.state.tabs.find((t) => t.id === 1).mutedInfo.muted, true);
  assert.equal(f.state.tabs.find((t) => t.id === 2).mutedInfo.muted, true);
});

test("toggle-mute falls back to the active tab when nothing is audible or extension-muted", async () => {
  const f = fixture({
    tabs: [
      { id: 1, cookieStoreId: A, active: true, audible: false, mutedInfo: { muted: false } },
      { id: 2, cookieStoreId: B, active: false, audible: false, mutedInfo: { muted: false } },
    ],
  });
  await f.run("toggleMuteOnAudibleTab()");
  assert.equal(f.state.tabs.find((t) => t.id === 1).mutedInfo.muted, true);
  assert.equal(f.state.tabs.find((t) => t.id === 2).mutedInfo.muted, false);
});

test("opening a new active tab in a collapsed container group expands that group after debounce", async () => {
  const f = fixture({
    tabs: [
      { id: 1, cookieStoreId: A, groupId: 10, active: false },
      { id: 2, cookieStoreId: B, groupId: 20, active: false },
      // Newly created foreground tab in container B, not yet grouped.
      { id: 3, cookieStoreId: B, groupId: -1, active: true },
    ],
    groups: [
      { id: 10, title: "Client-A", collapsed: false },
      { id: 20, title: "Client-B", collapsed: true },
    ],
  });
  await f.events.tabsOnCreated.emit(f.state.tabs[2]);
  await f.events.tabsOnActivated.emit({ tabId: 3, windowId: 1 });
  await f.drain();
  // Before debounce fires, both groups were collapsed because tab 3 had groupId -1.
  assert.equal(f.groupFor(1).collapsed, true);
  assert.equal(f.groupFor(2).collapsed, true);

  // Once debounce places tab 3 into group 20, group 20 expands while group 10 stays collapsed.
  await f.flushTimers();
  assert.equal(f.groupFor(3).id, 20);
  assert.equal(f.groupFor(3).collapsed, false);
  assert.equal(f.groupFor(1).collapsed, true);
});

test("opening a background tab in a new container auto-collapses the newly created group", async () => {
  const f = fixture({
    tabs: [
      { id: 1, cookieStoreId: A, groupId: 10, active: true },
      { id: 2, cookieStoreId: B, groupId: -1, active: false },
    ],
    groups: [{ id: 10, title: "Client-A", collapsed: false }],
  });
  await f.run("handleSingleTab(2)");
  assert.equal(f.groupFor(1).collapsed, false);
  assert.equal(f.groupFor(2).collapsed, true);
});

test("regroupAllWindows reconciles auto-collapse against each window's active tab", async () => {
  const f = fixture({
    tabs: [
      { id: 1, cookieStoreId: A, active: true },
      { id: 2, cookieStoreId: B, active: false },
    ],
  });
  await f.run();
  assert.equal(f.groupFor(1).collapsed, false);
  assert.equal(f.groupFor(2).collapsed, true);
});

test("withLock propagates errors to regroup-all callers without poisoning the queue", async () => {
  const f = fixture({
    tabs: [{ id: 1, cookieStoreId: A }],
  });
  const origGetAll = f.browser.windows.getAll;
  f.browser.windows.getAll = async () => {
    throw new Error("storage failure");
  };

  const failRes = await f.events.runtimeOnMessage.emit({ type: "regroup-all" });
  assert.equal(failRes.ok, false);
  assert.match(failRes.error, /storage failure/);

  // Queue must remain usable after a rejected task.
  f.browser.windows.getAll = origGetAll;
  const okRes = await f.events.runtimeOnMessage.emit({ type: "regroup-all" });
  assert.equal(okRes.ok, true);
  assert.equal(f.groupFor(1).title, "Client-A");
});

test("manual groups with container tabs are never emptied or deleted by regroup or new tabs", async () => {
  const f = fixture({
    tabs: [
      { id: 1, cookieStoreId: A, groupId: 10 },
      { id: 2, cookieStoreId: A, groupId: 20 },
      { id: 3, cookieStoreId: A, groupId: 20 },
      { id: 4, cookieStoreId: A, groupId: -1 },
    ],
    groups: [
      { id: 10, title: "Client-A", color: "red" },
      { id: 20, title: "Sprint", color: "purple" },
    ],
    map: { [`1::${A}`]: 10 },
  });
  await f.run();
  // Tabs 2 & 3 stay in manual group 20; ungrouped tab 4 goes into default group 10.
  assert.equal(f.groupFor(1).id, 10);
  assert.equal(f.groupFor(2).id, 20);
  assert.equal(f.groupFor(3).id, 20);
  assert.equal(f.groupFor(2).title, "Sprint");
  assert.equal(f.groupFor(4).id, 10);

  // A new tab opened directly inside manual group 20 (e.g. "New tab in group") stays there.
  const tabInManualGroup = { id: 5, windowId: 1, cookieStoreId: A, groupId: 20, pinned: false };
  f.state.tabs.push(tabInManualGroup);
  await f.run("handleSingleTab(5)");
  assert.equal(f.groupFor(5).id, 20);
});

test("renaming a default group detaches it, and renaming it back restores its original default-group function", async () => {
  const f = fixture({
    tabs: [{ id: 1, cookieStoreId: A, groupId: 10 }],
    groups: [{ id: 10, title: "Client-A", color: "red" }],
    map: { [`1::${A}`]: 10 },
  });

  // 1. User renames default group 10 to "Sprint" and changes its color to purple.
  f.state.groups[0].title = "Sprint";
  f.state.groups[0].color = "purple";
  await f.events.tabGroupsOnUpdated.emit({ ...f.state.groups[0] });
  await f.drain();
  await f.flushTimers();
  assert.equal(f.state.storage.containerGroupMap[`1::${A}`], undefined);
  assert.equal(f.groupFor(1).title, "Sprint");
  assert.equal(f.groupFor(1).color, "purple");

  // 2. While detached, container renames do not overwrite "Sprint".
  await f.events.contextualIdentitiesOnUpdated.emit({
    contextualIdentity: { cookieStoreId: A, name: "Client-A", color: "orange" },
  });
  await f.drain();
  assert.equal(f.groupFor(1).title, "Sprint");
  assert.equal(f.groupFor(1).color, "purple");

  // 3. User renames group 10 back to "Client-A": it immediately regains default-group ownership.
  f.state.groups[0].title = "Client-A";
  await f.events.tabGroupsOnUpdated.emit({ ...f.state.groups[0] });
  await f.drain();
  assert.equal(f.state.storage.containerGroupMap[`1::${A}`], 10);

  // After debounce settles, its container color is restored.
  await f.flushTimers();
  assert.equal(f.groupFor(1).color, "red");

  // 4. New ungrouped container A tabs go back into group 10.
  f.state.tabs.push({ id: 2, windowId: 1, cookieStoreId: A, groupId: -1, pinned: false });
  await f.run("handleSingleTab(2)");
  assert.equal(f.groupFor(2).id, 10);

  // 5. Future container renames update group 10 again.
  await f.events.contextualIdentitiesOnUpdated.emit({
    contextualIdentity: { cookieStoreId: A, name: "Renamed-A", color: "green" },
  });
  await f.drain();
  assert.equal(f.groupFor(1).title, "Renamed-A");
  assert.equal(f.groupFor(1).color, "green");
});

test("live typing past a container name does not flash color or overwrite the title", async () => {
  const f = fixture({
    tabs: [{ id: 1, cookieStoreId: A, groupId: 10 }],
    groups: [{ id: 10, title: "Sprint", color: "purple" }],
    map: {},
  });

  // User types "Client-A" on their way to typing "Client-A 2".
  f.state.groups[0].title = "Client-A";
  await f.events.tabGroupsOnUpdated.emit({ ...f.state.groups[0] });
  await f.drain();
  assert.equal(f.groupFor(1).color, "purple");

  // Next keystrokes continue past the container name before debounce fires.
  f.state.groups[0].title = "Client-A 2";
  await f.events.tabGroupsOnUpdated.emit({ ...f.state.groups[0] });
  await f.drain();
  await f.flushTimers();

  assert.equal(f.state.storage.containerGroupMap[`1::${A}`], undefined);
  assert.equal(f.groupFor(1).title, "Client-A 2");
  assert.equal(f.groupFor(1).color, "purple");
});

test("tabGroups.onMoved updates containerGroupMap when a default group moves across windows", async () => {
  const f = fixture({
    windows: [
      { id: 1, type: "normal" },
      { id: 2, type: "normal" },
    ],
    tabs: [{ id: 1, windowId: 2, cookieStoreId: A, groupId: 10 }],
    groups: [{ id: 10, windowId: 2, title: "Client-A", color: "red" }],
    map: { [`1::${A}`]: 10 },
  });
  await f.events.tabGroupsOnMoved.emit({ ...f.state.groups[0] });
  await f.drain();
  assert.deepEqual(f.state.storage.containerGroupMap, { [`2::${A}`]: 10 });
});

test("disabling audibleIndicator clears ♪ from both default and manual groups without moving tabs", async () => {
  const f = fixture({
    tabs: [
      { id: 1, cookieStoreId: A, groupId: 10, audible: true },
      { id: 2, cookieStoreId: A, groupId: 20, audible: true },
    ],
    groups: [
      { id: 10, title: "Client-A ♪", color: "red" },
      { id: 20, title: "Sprint ♪", color: "purple" },
    ],
    map: { [`1::${A}`]: 10 },
  });
  f.state.storage.settings = { autoCollapseInactiveGroups: true, audibleIndicator: false };
  await f.run();
  assert.equal(f.groupCalls.length, 0);
  assert.equal(f.groupFor(1).title, "Client-A");
  assert.equal(f.groupFor(2).title, "Sprint");
  assert.equal(f.groupFor(2).color, "purple");
});
