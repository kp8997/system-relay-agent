import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { TaskFields, TaskRecord } from "../shared/chat.js";
import type { RelayDatabase } from "./db.js";
import { DocumentLibraryError } from "./documents.js";
import { MAX_TASK_IMAGES, parsePrd, serializePrd, slugifyTaskTitle, stripHtmlComments, TASK_IMAGE_NAME } from "./prdTasks.js";
import { resolveNoteImage } from "./notes.js";

/**
 * PRD task files in uploaded_documents/tasks/. Each file has a task row (state, auto-run) and a
 * search-index row. The file is the source of truth for the fields; the row for everything else.
 */

const TASKS_DIR = "tasks";

function tasksRoot(uploadedDocsRoot: string): string {
  const dir = path.join(path.resolve(uploadedDocsRoot), TASKS_DIR);
  fs.mkdirSync(dir, { recursive: true });
  return fs.realpathSync(dir);
}

/** Resolve a task path (tasks/…md) to a host path that can't escape tasks/. */
function resolveTaskFile(uploadedDocsRoot: string, taskPath: string): string {
  if (!taskPath.startsWith(`${TASKS_DIR}/`) || !taskPath.endsWith(".md") || taskPath.includes("..")) {
    throw new DocumentLibraryError("forbidden_path", `Invalid task path "${taskPath}"`, 403);
  }
  const root = tasksRoot(uploadedDocsRoot);
  const target = path.resolve(path.dirname(root), taskPath);
  const rel = path.relative(root, target);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new DocumentLibraryError("forbidden_path", "Task path escapes tasks/", 403);
  }
  return target;
}

function indexTaskDocument(db: RelayDatabase, taskPath: string, title: string, content: string, body: string): void {
  const buffer = Buffer.from(content, "utf8");
  const cleanBody = stripHtmlComments(body).trim();
  db.upsertDocument({
    zone: "tasks",
    relativePath: taskPath,
    title: title || path.basename(taskPath),
    filename: path.basename(taskPath),
    mimeType: "text/markdown",
    extension: ".md",
    sizeBytes: buffer.length,
    sha256: createHash("sha256").update(buffer).digest("hex"),
    extractedText: cleanBody,
    extractionStatus: cleanBody ? "indexed" : "empty"
  });
}

export function readTask(
  uploadedDocsRoot: string,
  task: TaskRecord
): { body: string; content: string; images: string[] } {
  const content = fs.readFileSync(resolveTaskFile(uploadedDocsRoot, task.path), "utf8");
  const parsed = parsePrd(content, task.title);
  return { body: parsed.body, content, images: parsed.images.filter((name) => taskImageExists(uploadedDocsRoot, name)) };
}

const TASK_IMAGES_DIR = "_images";

/** Host path of a pasted task image, or null for a name that isn't one. */
export function resolveTaskImage(uploadedDocsRoot: string, name: string): string | null {
  if (!TASK_IMAGE_NAME.test(name)) {
    return null;
  }
  return path.join(tasksRoot(uploadedDocsRoot), TASK_IMAGES_DIR, name);
}

export function taskImageExists(uploadedDocsRoot: string, name: string): boolean {
  const file = resolveTaskImage(uploadedDocsRoot, name);
  return Boolean(file && fs.existsSync(file));
}

/** Store an (already optimized) pasted image under its content hash; the same image is kept once. */
export function saveTaskImage(uploadedDocsRoot: string, buffer: Buffer, extension: string): string {
  const ext = extension.replace(/^\./, "").toLowerCase();
  const name = `${createHash("sha256").update(buffer).digest("hex").slice(0, 16)}.${ext}`;
  const file = resolveTaskImage(uploadedDocsRoot, name);
  if (!file) {
    throw new DocumentLibraryError("bad_request", "Unsupported image type", 400);
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (!fs.existsSync(file)) {
    fs.writeFileSync(file, buffer, { mode: 0o644 });
  }
  return name;
}

function ensureTaskImageAvailable(uploadedDocsRoot: string, name: string): boolean {
  if (taskImageExists(uploadedDocsRoot, name)) {
    return true;
  }
  const taskDest = resolveTaskImage(uploadedDocsRoot, name);
  const noteSrc = resolveNoteImage(uploadedDocsRoot, name);
  if (!taskDest || !noteSrc || !fs.existsSync(noteSrc)) {
    return false;
  }
  fs.mkdirSync(path.dirname(taskDest), { recursive: true });
  if (!fs.existsSync(taskDest)) {
    fs.copyFileSync(noteSrc, taskDest);
    fs.chmodSync(taskDest, 0o644);
  }
  return true;
}

function cleanImageList(uploadedDocsRoot: string, images: readonly string[]): string[] {
  return Array.from(new Set(images))
    .filter((name) => ensureTaskImageAvailable(uploadedDocsRoot, name))
    .slice(0, MAX_TASK_IMAGES);
}

export function createTaskFile(
  db: RelayDatabase,
  uploadedDocsRoot: string,
  fields: TaskFields,
  body: string,
  images: readonly string[] = []
): TaskRecord {
  const root = tasksRoot(uploadedDocsRoot);
  const slug = slugifyTaskTitle(fields.title);
  let name = `${slug}.md`;
  for (let n = 2; fs.existsSync(path.join(root, name)); n += 1) {
    name = `${slug}-${n}.md`;
  }
  const taskPath = `${TASKS_DIR}/${name}`;
  const content = serializePrd(fields, body, cleanImageList(uploadedDocsRoot, images));
  fs.writeFileSync(path.join(root, name), content, { flag: "wx", mode: 0o644 });
  indexTaskDocument(db, taskPath, fields.title, content, body);
  return db.upsertTaskFromFile(taskPath, fields);
}

export function saveTaskFile(
  db: RelayDatabase,
  uploadedDocsRoot: string,
  task: TaskRecord,
  fields: TaskFields,
  body: string,
  images: readonly string[] = []
): TaskRecord {
  const content = serializePrd(fields, body, cleanImageList(uploadedDocsRoot, images));
  fs.writeFileSync(resolveTaskFile(uploadedDocsRoot, task.path), content, { mode: 0o644 });
  indexTaskDocument(db, task.path, fields.title, content, body);
  return db.upsertTaskFromFile(task.path, fields);
}

export function deleteTaskFile(db: RelayDatabase, uploadedDocsRoot: string, task: TaskRecord): void {
  const file = resolveTaskFile(uploadedDocsRoot, task.path);
  if (fs.existsSync(file)) {
    fs.unlinkSync(file);
  }
  const doc = db.getDocumentByRelativePath(task.path);
  if (doc) {
    db.deleteDocument(doc.document.id);
  }
  db.deleteTask(task.id);
}

/** Create or refresh the task row for a file already in tasks/ (uploads, migration, edits on disk). */
export function registerTaskFile(db: RelayDatabase, uploadedDocsRoot: string, taskPath: string): TaskRecord {
  const content = fs.readFileSync(resolveTaskFile(uploadedDocsRoot, taskPath), "utf8");
  const { fields, body } = parsePrd(content, path.basename(taskPath, ".md"));
  indexTaskDocument(db, taskPath, fields.title, content, body);
  return db.upsertTaskFromFile(taskPath, fields);
}

function listMarkdown(dir: string, prefix: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith(".")) {
      continue;
    }
    const rel = `${prefix}/${entry.name}`;
    if (entry.isDirectory()) {
      out.push(...listMarkdown(path.join(dir, entry.name), rel));
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith(".md")) {
      out.push(rel);
    }
  }
  return out;
}

/** Startup sync: every Markdown file in tasks/ has a task row; rows without a file are removed. */
export function syncTasksFromFolder(db: RelayDatabase, uploadedDocsRoot: string): { added: number; removed: number } {
  const root = tasksRoot(uploadedDocsRoot);
  const files = new Set(listMarkdown(root, TASKS_DIR));
  let added = 0;
  for (const taskPath of files) {
    if (!db.getTaskByPath(taskPath)) {
      registerTaskFile(db, uploadedDocsRoot, taskPath);
      added += 1;
    }
  }
  let removed = 0;
  for (const task of db.listTasks()) {
    if (!files.has(task.path) && task.state !== "running") {
      db.deleteTask(task.id);
      removed += 1;
    }
  }
  return { added, removed };
}
