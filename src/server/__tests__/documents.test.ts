import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import type {
  DeleteDocumentResponse,
  GetDocumentContentResponse,
  ListDocumentsResponse,
  UploadDocumentResponse
} from "../../shared/chat.js";
import { createRelayApp } from "../app.js";
import type { ServerConfig } from "../config.js";
import { createDatabase } from "../db.js";
import {
  deleteOriginalDocument,
  DocumentLibraryError,
  uploadOriginalDocument
} from "../documents.js";

const AUTH_HEADERS = {
  "Tailscale-User-Login": "owner@example.com"
};

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc ^= buf[i]!;
    for (let j = 0; j < 8; j += 1) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function buildMinimalZip(entries: Array<{ name: string; data: Buffer }>): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const compressed = zlib.deflateRawSync(entry.data);
    const crc = crc32(entry.data);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0, 6);
    localHeader.writeUInt16LE(8, 8);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(entry.data.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    const localChunk = Buffer.concat([localHeader, nameBuf, compressed]);
    localParts.push(localChunk);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0, 8);
    centralHeader.writeUInt16LE(8, 10);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(compressed.length, 20);
    centralHeader.writeUInt32LE(entry.data.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(Buffer.concat([centralHeader, nameBuf]));
    offset += localChunk.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localParts, centralDir, eocd]);
}

function buildFlatePdf(text: string): Buffer {
  const contentStream = `BT /F1 12 Tf 72 720 Td (${text}) Tj ET`;
  const compressed = zlib.deflateSync(Buffer.from(contentStream, "latin1"));
  const header = Buffer.from(
    `%PDF-1.4\n1 0 obj << /Length ${compressed.length} /Filter /FlateDecode >>\nstream\n`,
    "latin1"
  );
  const footer = Buffer.from("\nendstream\nendobj\n%%EOF\n", "latin1");
  return Buffer.concat([header, compressed, footer]);
}

function createTestConfig(
  reposRoot: string,
  uploadedDocsRoot: string,
  overrides: Partial<ServerConfig> = {}
): ServerConfig {
  return {
    host: "127.0.0.1",
    port: 8787,
    dbPath: ":memory:",
    reposRoot,
    auth: {
      allowedTailscaleUser: "owner@example.com",
      isProduction: false,
      devAuthBypass: false,
      devAuthUser: "dev@local.tailnet"
    },
    runtimeMode: "fake-acp",
    sandbox: {
      dockerBin: "docker",
      image: "system-relay-sandbox:latest",
      network: "system-relay-internal",
      proxyUrl: "http://relay-proxy:3128",
      oauthVolume: "system-relay-gemini-oauth",
      contextRoot: makeTempDir("relay-doc-context-"),
      uploadedDocsRoot,
      uid: 1001,
      gid: 1001,
      memoryLimit: "2g",
      cpus: "1.5",
      pidsLimit: 256,
      warmIdleMs: 1_800_000,
      maxWarmSessions: 4
    },
    ...overrides
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("Document Library uploads, text extraction, and SQLite FTS5", () => {
  it("stores 0644 task and note uploads, extracts Markdown/PDF/DOCX text, and supports FTS5 search and delete", () => {
    const uploadedDocsRoot = makeTempDir("relay-docs-lib-");
    const db = createDatabase(":memory:");

    try {
      const mdResult = uploadOriginalDocument({
        db,
        uploadedDocsRoot,
        kind: "task",
        filename: "architecture.md",
        title: "Relay Architecture Notes",
        buffer: Buffer.from("# System Relay\nZero trust gateway over Tailscale Serve.\n", "utf8")
      });
      expect(mdResult.document.relativePath).toBe("tasks/architecture.md");
      expect(mdResult.document.zone).toBe("tasks");
      expect(mdResult.document.extractionStatus).toBe("indexed");

      const mdDiskPath = path.join(uploadedDocsRoot, "tasks", "architecture.md");
      expect(fs.statSync(mdDiskPath).mode & 0o777).toBe(0o644);

      const pdfBuffer = buildFlatePdf("Quarterly Revenue Forecast 2027");
      const pdfResult = uploadOriginalDocument({
        db,
        uploadedDocsRoot,
        filename: "forecast.pdf",
        mimeType: "application/pdf",
        folder: "finance",
        buffer: pdfBuffer
      });
      expect(pdfResult.document.relativePath).toBe("notes/finance/forecast.pdf");
      expect(pdfResult.document.extractionStatus).toBe("indexed");

      const docxXml =
        '<?xml version="1.0"?><w:document><w:body><w:p><w:r><w:t>Vendor Contract &amp; SLA Terms</w:t></w:r></w:p></w:body></w:document>';
      const docxBuffer = buildMinimalZip([{ name: "word/document.xml", data: Buffer.from(docxXml, "utf8") }]);
      const docxResult = uploadOriginalDocument({
        db,
        uploadedDocsRoot,
        filename: "contract.docx",
        buffer: docxBuffer
      });
      expect(docxResult.document.extractionStatus).toBe("indexed");

      // Also index an agent note directly in DB to verify zone filtering
      const noteRecord = db.upsertDocument({
        zone: "notes",
        relativePath: "notes/tailscale-note.md",
        title: "Tailscale Agent Summary",
        filename: "tailscale-note.md",
        mimeType: "text/markdown",
        extension: ".md",
        sizeBytes: 32,
        sha256: "deadbeef",
        extractedText: "Extracted summary mentioning Tailscale and forecast.",
        extractionStatus: "indexed"
      });
      expect(noteRecord.zone).toBe("notes");

      const pdfMatches = db.searchDocuments("Quarterly Forecast");
      expect(pdfMatches.map((item) => item.id)).toEqual([pdfResult.document.id]);

      const docxMatches = db.searchDocuments("SLA");
      expect(docxMatches.map((item) => item.id)).toEqual([docxResult.document.id]);

      const tailscaleOriginalsOnly = db.searchDocuments("Tailscale", { zone: "tasks" });
      expect(tailscaleOriginalsOnly.map((item) => item.id)).toEqual([mdResult.document.id]);

      const tailscaleNotesOnly = db.searchDocuments("Tailscale", { zone: "notes" });
      expect(tailscaleNotesOnly.map((item) => item.id)).toEqual([noteRecord.id]);

      // Uploads never overwrite an existing file
      expect(() =>
        uploadOriginalDocument({
          db,
          uploadedDocsRoot,
          kind: "task",
          filename: "architecture.md",
          buffer: Buffer.from("# Overwrite attempt", "utf8")
        })
      ).toThrowError(DocumentLibraryError);

      // Tasks must be Markdown
      expect(() =>
        uploadOriginalDocument({ db, uploadedDocsRoot, kind: "task", filename: "plan.pdf", buffer: pdfBuffer })
      ).toThrowError(/Tasks must be Markdown/);

      // Cannot delete versioned Markdown notes
      expect(() => deleteOriginalDocument(db, uploadedDocsRoot, noteRecord.id)).toThrowError(
        DocumentLibraryError
      );

      // Deleting an uploaded note file removes it on disk AND from the FTS5 index
      const deleted = deleteOriginalDocument(db, uploadedDocsRoot, docxResult.document.id);
      expect(deleted.id).toBe(docxResult.document.id);
      expect(fs.existsSync(path.join(uploadedDocsRoot, "notes", "contract.docx"))).toBe(false);
      expect(db.searchDocuments("SLA")).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("rejects spoofed magic bytes, disallowed extensions, traversal paths, dotfiles, and quota overflows", () => {
    const uploadedDocsRoot = makeTempDir("relay-docs-sec-");
    const db = createDatabase(":memory:");
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);

    try {
      // PNG magic uploaded disguised as .pdf -> 415
      expect(() =>
        uploadOriginalDocument({
          db,
          uploadedDocsRoot,
          filename: "spoof.pdf",
          mimeType: "application/pdf",
          buffer: pngBytes
        })
      ).toThrowError(/File signature does not match PDF/);

      // Plain text disguised as .png -> 415
      expect(() =>
        uploadOriginalDocument({
          db,
          uploadedDocsRoot,
          filename: "spoof.png",
          mimeType: "image/png",
          buffer: Buffer.from("not an image", "utf8")
        })
      ).toThrowError(/Image magic bytes/);

      // Disallowed script extension -> 415
      expect(() =>
        uploadOriginalDocument({
          db,
          uploadedDocsRoot,
          filename: "install.sh",
          buffer: Buffer.from("#!/bin/sh\necho hi\n", "utf8")
        })
      ).toThrowError(/Unsupported file extension/);

      // Traversal / dotfile rejection -> 400 / 403
      expect(() =>
        uploadOriginalDocument({
          db,
          uploadedDocsRoot,
          filename: "notes.md",
          folder: "../../etc",
          buffer: Buffer.from("hello", "utf8")
        })
      ).toThrowError(/dot-prefixed|illegal/i);

      expect(() =>
        uploadOriginalDocument({
          db,
          uploadedDocsRoot,
          filename: ".env.txt",
          buffer: Buffer.from("SECRET=1", "utf8")
        })
      ).toThrowError(/Hidden or dot-prefixed/);

      // Per-file quota rejection -> 413
      try {
        uploadOriginalDocument({
          db,
          uploadedDocsRoot,
          filename: "big.txt",
          buffer: Buffer.from("1234567890", "utf8"),
          maxFileBytes: 5,
          maxTotalBytes: 100
        });
        expect.fail("Expected per-file quota error");
      } catch (error) {
        expect(error).toBeInstanceOf(DocumentLibraryError);
        expect((error as DocumentLibraryError).status).toBe(413);
      }

      // Total quota rejection -> 413
      uploadOriginalDocument({
        db,
        uploadedDocsRoot,
        filename: "first.txt",
        buffer: Buffer.from("123456", "utf8"),
        maxFileBytes: 10,
        maxTotalBytes: 10
      });
      try {
        uploadOriginalDocument({
          db,
          uploadedDocsRoot,
          filename: "second.txt",
          buffer: Buffer.from("12345", "utf8"),
          maxFileBytes: 10,
          maxTotalBytes: 10
        });
        expect.fail("Expected total quota error");
      } catch (error) {
        expect(error).toBeInstanceOf(DocumentLibraryError);
        expect((error as DocumentLibraryError).status).toBe(413);
      }
    } finally {
      db.close();
    }
  });

  it("handles multipart uploads, search, content preview, raw downloads, and deletes via Relay API", async () => {
    const baseDir = makeTempDir("relay-docs-http-");
    const reposRoot = path.join(baseDir, "repos");
    const uploadedDocsRoot = path.join(baseDir, "uploaded_documents");
    fs.mkdirSync(path.join(reposRoot, "alpha", ".git"), { recursive: true });
    fs.mkdirSync(uploadedDocsRoot, { recursive: true });

    const db = createDatabase(":memory:");
    const app = createRelayApp({
      config: createTestConfig(reposRoot, uploadedDocsRoot, {
        documents: { maxFileBytes: 1024, maxTotalBytes: 2048 }
      }),
      db
    });

    try {
      const form = new FormData();
      form.set("file", new File(["# Runbook\nRestart proxy cleanly.\n"], "runbook.md", { type: "text/markdown" }));
      form.set("title", "Operations Runbook");
      form.set("kind", "task");

      const uploadRes = await app.request("/api/documents/upload", {
        method: "POST",
        headers: AUTH_HEADERS,
        body: form
      });
      expect(uploadRes.status).toBe(201);
      const uploaded = (await uploadRes.json()) as UploadDocumentResponse;
      expect(uploaded.document.relativePath).toBe("tasks/runbook.md");

      // "originals" is still accepted as the legacy name of the tasks zone
      const searchRes = await app.request("/api/documents?q=Runbook&zone=originals", {
        headers: AUTH_HEADERS
      });
      expect(searchRes.status).toBe(200);
      const searchBody = (await searchRes.json()) as ListDocumentsResponse;
      expect(searchBody.documents).toHaveLength(1);
      expect(searchBody.documents[0]?.id).toBe(uploaded.document.id);

      const previewRes = await app.request(`/api/documents/${uploaded.document.id}/content`, {
        headers: AUTH_HEADERS
      });
      expect(previewRes.status).toBe(200);
      const previewBody = (await previewRes.json()) as GetDocumentContentResponse;
      expect(previewBody.previewText).toContain("Restart proxy cleanly.");

      const rawRes = await app.request(`/api/documents/${uploaded.document.id}/content?raw=1`, {
        headers: AUTH_HEADERS
      });
      expect(rawRes.status).toBe(200);
      expect(await rawRes.text()).toContain("Restart proxy cleanly.");

      // Quota exceed via HTTP multipart returns 413
      const bigForm = new FormData();
      bigForm.set("file", new File(["a".repeat(1500)], "huge.txt", { type: "text/plain" }));
      const hugeRes = await app.request("/api/documents/originals", {
        method: "POST",
        headers: AUTH_HEADERS,
        body: bigForm
      });
      expect(hugeRes.status).toBe(413);

      const deleteRes = await app.request(`/api/documents/${uploaded.document.id}`, {
        method: "DELETE",
        headers: AUTH_HEADERS
      });
      expect(deleteRes.status).toBe(200);
      const deleteBody = (await deleteRes.json()) as DeleteDocumentResponse;
      expect(deleteBody.deleted).toBe(true);
      expect(deleteBody.totalBytes).toBe(0);
    } finally {
      db.close();
    }
  });
});
