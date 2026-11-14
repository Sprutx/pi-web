import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { BOOKMARK_PREVIEW_CHARS, collectBookmarks, collectSessionBookmarks, sessionLabels, truncatePreview } = await jiti.import("./bookmarks.ts");
const { branchEndFrom, isEntryOnBranch } = await jiti.import("./bookmark-branch.ts");

const session = {
  id: "s1",
  path: "/tmp/one.jsonl",
  cwd: "/root/pi-work",
  name: "pi-web patch (bug 1)",
  firstMessage: "hello",
};

let seq = 0;
function message(role, text) {
  seq += 1;
  return { type: "message", id: `m${seq}`, timestamp: `2026-09-29T0${seq}:00.000Z`, message: { role, content: [{ type: "text", text }] } };
}

function label(targetId, value, timestamp = "2026-09-29T10:00:00.000Z") {
  return { type: "label", id: `l${++seq}`, timestamp, targetId, label: value };
}

test("label 指向消息：取该消息文本作为 превью", () => {
  const user = message("user", "  разбери   баг\nс плагином  ");
  const [bookmark] = collectSessionBookmarks([user, label(user.id, "баг - agegr pi-web")], session);
  assert.equal(bookmark.label, "баг - agegr pi-web");
  assert.equal(bookmark.preview, "разбери баг с плагином");
  assert.equal(bookmark.role, "user");
  assert.equal(bookmark.sessionId, "s1");
  assert.equal(bookmark.sessionName, "pi-web patch (bug 1)");
  assert.equal(bookmark.entryId, user.id);
});

test("предпросмотр обрезается с многоточием", () => {
  const long = "я".repeat(BOOKMARK_PREVIEW_CHARS + 40);
  const user = message("user", long);
  const [bookmark] = collectSessionBookmarks([user, label(user.id, "длинная")], session);
  assert.equal(bookmark.preview.length, BOOKMARK_PREVIEW_CHARS);
  assert.ok(bookmark.preview.endsWith("…"));
  assert.equal(truncatePreview("a\n\n b"), "a b");
});

test("несколько label на одну запись: последний побеждает, пустой удаляет", () => {
  const user = message("user", "текст");
  const entries = [
    user,
    label(user.id, "старое", "2026-09-29T09:00:00.000Z"),
    label(user.id, "новое", "2026-09-29T11:00:00.000Z"),
  ];
  const [bookmark] = collectSessionBookmarks(entries, session);
  assert.equal(bookmark.label, "новое");
  assert.equal(bookmark.preview, "текст");
  assert.equal(bookmark.timestamp, "2026-09-29T11:00:00.000Z");

  // Явная очистка метки удаляет закладку целиком.
  assert.deepEqual(collectSessionBookmarks([...entries, label(user.id, "", "2026-09-29T12:00:00.000Z")], session), []);
  assert.deepEqual(collectSessionBookmarks([...entries, label(user.id, undefined)], session), []);
});

test("label на запись без текста остаётся закладкой без превью", () => {
  const entries = [{ type: "toolCall", id: "t1", timestamp: "2026-09-29T09:00:00.000Z" }, label("t1", "тул")];
  const [bookmark] = collectSessionBookmarks(entries, session);
  assert.equal(bookmark.preview, "");
  assert.equal(bookmark.role, "entry");
  assert.equal(bookmark.label, "тул");
});

test("имя сессии: закладка, иначе первый кадр, иначе путь", () => {
  const named = collectSessionBookmarks(bookmarkFor(), session);
  assert.equal(named[0].sessionName, "pi-web patch (bug 1)");
  const firstFrame = collectSessionBookmarks(bookmarkFor(), { ...session, name: "", firstMessage: "первое сообщение" });
  assert.equal(firstFrame[0].sessionName, "первое сообщение");
  const fallback = collectSessionBookmarks(bookmarkFor(), { ...session, name: "", firstMessage: "", cwd: "" });
  assert.equal(fallback[0].sessionName, "/tmp/one.jsonl");
});

function bookmarkFor() {
  const user = message("user", "x");
  return [user, label(user.id, "a")];
}

function writeSession(dir, id, cwd, name, entries) {
  const file = path.join(dir, `${id}.jsonl`);
  const header = { type: "session", id, cwd, name, created: "2026-09-29T00:00:00.000Z" };
  fs.writeFileSync(file, [header, ...entries].map((entry) => JSON.stringify(entry)).join("\n") + "\n");
  return file;
}

test("collectBookmarks: только целевой cwd, новые сверху, битые файлы не роняют индекс", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bookmarks-"));
  const first = message("user", "первый");
  const a = writeSession(dir, "aaa", "/root/pi-work", "A", [first, label(first.id, "старый", "2026-09-28T10:00:00.000Z")]);
  const second = message("user", "второй");
  writeSession(dir, "bbb", "/root/other", "B", [second, label(second.id, "чужой проект", "2026-09-29T10:00:00.000Z")]);
  fs.writeFileSync(path.join(dir, "broken.jsonl"), '{"type":"session"\nnot json at all\n');

  const all = await collectBookmarks([
    { id: "aaa", path: a, cwd: "/root/pi-work", name: "A", firstMessage: "", messageCount: 1, created: "", modified: "", transient: false },
    { id: "bbb", path: path.join(dir, "bbb.jsonl"), cwd: "/root/other", name: "B", firstMessage: "", messageCount: 1, created: "", modified: "", transient: false },
    { id: "ccc", path: path.join(dir, "missing.jsonl"), cwd: "/root/pi-work", name: "C", firstMessage: "", messageCount: 0, created: "", modified: "", transient: false },
  ]);
  assert.deepEqual(all.map((b) => b.label), ["чужой проект", "старый"]);

  const scoped = await collectBookmarks([
    { id: "aaa", path: a, cwd: "/root/pi-work", name: "A", firstMessage: "", messageCount: 1, created: "", modified: "", transient: false },
  ], { cwd: "/root/pi-work" });
  assert.deepEqual(scoped.map((b) => b.label), ["старый"]);

  fs.rmSync(dir, { recursive: true, force: true });
});

test("метки сессии: последняя побеждает, пустая снимает, без меток — undefined", () => {
  const a = message("user", "a");
  const b = message("assistant", "b");
  assert.equal(sessionLabels([a, b]), undefined);
  assert.deepEqual(
    sessionLabels([a, b, label(a.id, "старое"), label(a.id, "новое"), label(b.id, "есть"), label(b.id, "")]),
    { [a.id]: "новое" },
  );
});

// Проекция дерева: r → (a, b сжаты) → c ветвится на d (лист ветки 1, x сжат) и e.
function node(id, children = [], compressedEntryIds) {
  return { entry: { id }, children, ...(compressedEntryIds ? { compressedEntryIds } : {}) };
}
const tree = [node("r", [node("c", [node("d", [], ["x"]), node("e")], ["a", "b"])])];

test("запись на ветке: предки листа, сжатые звенья и сам лист", () => {
  for (const id of ["r", "a", "b", "c", "x", "d"]) assert.ok(isEntryOnBranch(tree, "d", id), id);
  assert.equal(isEntryOnBranch(tree, "d", "e"), false);
  assert.equal(isEntryOnBranch(tree, "e", "x"), false);
  assert.ok(isEntryOnBranch(tree, "e", "a"));
});

test("лист внутри сжатой цепочки: звенья после него не на ветке", () => {
  assert.ok(isEntryOnBranch(tree, "a", "r"));
  assert.ok(isEntryOnBranch(tree, "a", "a"));
  assert.equal(isEntryOnBranch(tree, "a", "b"), false);
  assert.equal(isEntryOnBranch(tree, "a", "c"), false);
  assert.equal(isEntryOnBranch(tree, null, "r"), false);
  assert.equal(isEntryOnBranch(tree, "нет", "r"), false);
});

function stamped(id, timestamp, children = [], compressedEntryIds) {
  return { entry: { id, timestamp }, children, ...(compressedEntryIds ? { compressedEntryIds } : {}) };
}

test("конец ветки от закладки: самый новый лист под записью", () => {
  // r → c (a, b сжаты) ветвится на d (x сжат) и e; e новее d.
  const dated = [stamped("r", "2026-01-01T00:00:00.000Z", [
    stamped("c", "2026-01-01T00:03:00.000Z", [
      stamped("d", "2026-01-01T00:05:00.000Z", [], ["x"]),
      stamped("e", "2026-01-01T00:06:00.000Z"),
    ], ["a", "b"]),
  ])];
  assert.equal(branchEndFrom(dated, "r"), "e");
  assert.equal(branchEndFrom(dated, "a"), "e");
  assert.equal(branchEndFrom(dated, "c"), "e");
  assert.equal(branchEndFrom(dated, "x"), "d");
  assert.equal(branchEndFrom(dated, "d"), "d");
  assert.equal(branchEndFrom(dated, "нет"), null);
  // Старая ветка дописана позже: конец там, где писали последним.
  const reordered = [stamped("r", "2026-01-01T00:00:00.000Z", [
    stamped("d", "2026-01-01T00:09:00.000Z"),
    stamped("e", "2026-01-01T00:06:00.000Z"),
  ])];
  assert.equal(branchEndFrom(reordered, "r"), "d");
});

test("конец ветки без времени: последний лист в порядке дерева", () => {
  assert.equal(branchEndFrom(tree, "r"), "e");
  assert.equal(branchEndFrom(tree, "x"), "d");
});
