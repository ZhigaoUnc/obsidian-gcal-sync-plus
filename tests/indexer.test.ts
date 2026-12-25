import assert from "node:assert/strict";
import { TFile } from "obsidian";
import { TaskIndexer } from "../src/tasks/indexer";
import { Logger } from "../src/core/logger";
import { DEFAULT_SETTINGS, type Settings } from "../src/types";

// The plugin runs in Obsidian's renderer; provide the few globals it uses in Node tests.
if (typeof (globalThis as any).window === "undefined") {
  (globalThis as any).window = globalThis;
}

class FakeFile extends TFile {
  content: string;
  constructor(path: string, content: string, mtime = 1) {
    super();
    this.path = path;
    const parts = path.split("/");
    const name = parts[parts.length - 1];
    this.name = name;
    const lastDot = name.lastIndexOf(".");
    this.basename = lastDot >= 0 ? name.slice(0, lastDot) : name;
    this.extension = lastDot >= 0 ? name.slice(lastDot + 1) : "";
    this.content = content;
    this.stat = { ctime: mtime, mtime, size: content.length };
  }
}

class FakeVault {
  files = new Map<string, FakeFile>();
  addFile(path: string, content: string): FakeFile {
    const file = new FakeFile(path, content);
    this.files.set(path, file);
    return file;
  }
  getMarkdownFiles(): TFile[] {
    return Array.from(this.files.values()).filter((f) => f.extension.toLowerCase() === "md");
  }
  getAbstractFileByPath(path: string): TFile | null {
    return this.files.get(path) ?? null;
  }
  async cachedRead(file: TFile): Promise<string> {
    const found = this.files.get(file.path);
    if (!found) throw new Error("missing");
    return found.content;
  }
  async read(file: TFile): Promise<string> {
    return this.cachedRead(file);
  }
  async process(file: TFile, fn: (data: string) => string): Promise<string> {
    const found = this.files.get(file.path);
    if (!found) throw new Error("missing");
    const next = fn(found.content);
    found.content = next;
    found.stat.mtime += 1;
    found.stat.size = next.length;
    return next;
  }
}

let passed = 0;
function test(name: string, fn: () => void | Promise<void>): Promise<void> {
  return Promise.resolve()
    .then(fn)
    .then(() => {
      passed++;
      console.log(`  ok - ${name}`);
    });
}

async function main(): Promise<void> {
  console.log("task indexer");
  const vault = new FakeVault();
  const app = { vault } as any;
  const settings: Settings = {
    ...DEFAULT_SETTINGS,
    includeFolders: ["Notes"],
  };
  const changedEvents: Set<string>[] = [];
  const renames: Array<[string, string]> = [];
  let idCounter = 0;
  const indexer = new TaskIndexer({
    app,
    settings,
    logger: new Logger(),
    generateTaskId: () => `generatedid00000${++idCounter}`,
    isTaskIdTaken: () => false,
    onTasksChanged: (ids) => changedEvents.push(new Set(ids)),
    onFileRenamed: (oldPath, newPath) => renames.push([oldPath, newPath]),
  });

  const notes = vault.addFile(
    "Notes/todo.md",
    [
      "- [ ] Existing 📅 2026-12-25 <!-- task-id: existingid123456 -->",
      "- [ ] Fresh 📅 2026-12-26",
      "- [ ] No date",
      "```",
      "- [ ] Fenced 📅 2026-12-27",
      "```",
    ].join("\r\n")
  );
  vault.addFile("Outside/other.md", "- [ ] Other 📅 2026-12-25 <!-- task-id: outsideid1234567 -->");
  vault.addFile("Notes/plain.md", "# Just a note\r\nNo tasks here.\r\n");

  await test("load indexes only included markdown files with tasks", async () => {
    await indexer.load();
    assert.equal(indexer.getTasksForFile("Notes/todo.md").length, 3);
    assert.equal(indexer.getTasksForFile("Notes/plain.md").length, 0);
    assert.equal(indexer.getTask("outsideid1234567"), undefined);
    assert.equal(indexer.getAllTaskIds().size, 1);
  });

  await test("processFile injects one id into the incomplete dated task only", async () => {
    changedEvents.length = 0;
    const tasks = await indexer.syncFileNow(notes);
    assert.equal(tasks.length, 3);
    const lines = notes.content.split("\r\n");
    assert.ok(lines[1].includes("Fresh 📅 2026-12-26 <!-- task-id: generatedid000001 -->"));
    assert.ok(!lines[2].includes("task-id"));
    assert.ok(!lines[4].includes("task-id"));
    assert.equal(indexer.getAllTaskIds().size, 2);
    assert.ok(changedEvents.some((ids) => ids.has("generatedid000001")));
  });

  await test("applyTaskSnapshots rewrites matching lines atomically and preserves everything else", async () => {
    changedEvents.length = 0;
    const updates = new Map([
      [
        "existingid123456",
        {
          title: "Updated remotely",
          date: "2026-12-28",
          time: "09:30",
          endTime: "10:00",
          reminder: 5,
        },
      ],
    ]);
    const changed = await indexer.applyTaskSnapshots("Notes/todo.md", updates, 30);
    assert.equal(changed, true);
    const lines = notes.content.split("\r\n");
    assert.match(lines[0], /^- \[ \] Updated remotely 📅 2026-12-28 ⏰ 09:30 ➡️ 10:00 🔔 5m <!-- task-id: existingid123456 -->$/);
    assert.ok(lines[1].includes("Fresh 📅 2026-12-26"));
    assert.equal(lines[2], "- [ ] No date");
    assert.equal(lines[3], "```");
    assert.equal(lines[5], "```");
    const task = indexer.getTask("existingid123456")!;
    assert.equal(task.filePath, "Notes/todo.md");
    assert.equal(task.title, "Updated remotely");
    assert.equal(task.reminder, 5);

    const second = await indexer.applyTaskSnapshots(
      "Notes/todo.md",
      new Map([["existingid123456", updates.get("existingid123456")!]]),
      30
    );
    assert.equal(second, false);
  });

  await test("fileTaskContainsIdAsync recognizes IDs regardless of comment spacing", async () => {
    notes.content = notes.content.replace(
      "<!-- task-id: existingid123456 -->",
      "<!--   task-id:  existingid123456   -->"
    );
    assert.equal(await indexer.fileTaskContainsIdAsync("Notes/todo.md", "existingid123456"), "yes");
    assert.equal(await indexer.fileTaskContainsIdAsync("Notes/todo.md", "missing1234567890"), "no");
    assert.equal(await indexer.fileTaskContainsIdAsync("Outside/other.md", "outsideid1234567"), "excluded");
    assert.equal(await indexer.fileTaskContainsIdAsync("Outside/missing.md", "missing1234567890"), "excluded");
    assert.equal(await indexer.fileTaskContainsIdAsync("Notes/gone.md", "existingid123456"), "no");
  });

  await test("handleRename updates paths and IDs, and moving outside scope unindexes tasks", async () => {
    const moved = vault.files.get("Notes/todo.md")!;
    vault.files.delete("Notes/todo.md");
    moved.path = "Outside/todo.md";
    vault.files.set(moved.path, moved);
    changedEvents.length = 0;
    renames.length = 0;
    indexer.handleRename(moved, "Notes/todo.md");
    assert.equal(indexer.getTask("existingid123456"), undefined);
    assert.deepEqual(renames, [["Notes/todo.md", "Outside/todo.md"]]);
    assert.ok(changedEvents.some((ids) => ids.has("existingid123456")));

    // Move it back in and let the queued reprocessing complete.
    const back = moved;
    vault.files.delete("Outside/todo.md");
    back.path = "Notes/todo.md";
    vault.files.set(back.path, back);
    indexer.handleRename(back, "Outside/todo.md");
    await indexer.processFile(back, { ensureIds: false, emit: false });
    assert.ok(indexer.getTask("existingid123456"));
    assert.equal(indexer.getTask("existingid123456")!.filePath, "Notes/todo.md");
  });

  await test("handleFolderRename remaps indexed paths and emits the folder rename", () => {
    const file = new FakeFile("Notes/Sub/a.md", "- [ ] A 📅 2026-12-25 <!-- task-id: subid12345678901 -->");
    vault.files.set(file.path, file);
    indexer.ingestContent(file.path, file.content, false);
    vault.files.delete("Notes/Sub/a.md");
    file.path = "Notes/Moved/a.md";
    vault.files.set(file.path, file);
    changedEvents.length = 0;
    renames.length = 0;
    indexer.handleFolderRename("Notes/Sub", "Notes/Moved");
    assert.ok(indexer.getTask("subid12345678901"));
    assert.equal(indexer.getTask("subid12345678901")!.filePath, "Notes/Moved/a.md");
    assert.deepEqual(renames, [["Notes/Sub", "Notes/Moved"]]);
    assert.ok(changedEvents.some((ids) => ids.has("subid12345678901")));
  });

  await test("required hashtag filters ID injection while still indexing all tasks", async () => {
    const tagVault = new FakeVault();
    const tagFile = tagVault.addFile(
      "Notes/tagged.md",
      [
        "- [ ] Tagged 📅 2026-12-25 #GCal",
        "- [ ] Other tag 📅 2026-12-25 #work",
        "- [ ] No tag 📅 2026-12-25",
      ].join("\n")
    );
    const tagSettings: Settings = { ...DEFAULT_SETTINGS, includeFolders: ["Notes"], requiredTag: "#gcal" };
    let tagCounter = 0;
    const tagIndexer = new TaskIndexer({
      app: { vault: tagVault } as any,
      settings: tagSettings,
      logger: new Logger(),
      generateTaskId: () => `taggedid00000000${++tagCounter}`,
      isTaskIdTaken: () => false,
      onTasksChanged: () => undefined,
      onFileRenamed: () => undefined,
    });
    await tagIndexer.load();
    const tasks = await tagIndexer.syncFileNow(tagFile);
    assert.equal(tasks.length, 3);
    const lines = tagFile.content.split("\n");
    assert.ok(lines[0].includes("task-id: taggedid000000001"));
    assert.ok(lines[0].includes("#GCal"));
    assert.ok(!lines[1].includes("task-id"));
    assert.ok(!lines[2].includes("task-id"));
    assert.equal(tagIndexer.getAllTaskIds().size, 1);
    tagIndexer.stop();
  });

  await test("handleDelete removes tasks and notifies affected ids", async () => {
    const file = vault.files.get("Notes/todo.md")!;
    vault.files.delete(file.path);
    changedEvents.length = 0;
    indexer.handleDelete(file);
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(indexer.getTask("existingid123456"), undefined);
    assert.ok(changedEvents.some((ids) => ids.has("existingid123456")));
  });

  indexer.stop();
  console.log(`\n${passed} indexer tests passed.`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
