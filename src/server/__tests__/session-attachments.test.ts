import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";
import { afterEach, describe, expect, it } from "vitest";
import { createRelayApp } from "../app.js";
import { loadServerConfig } from "../config.js";
import { createDatabase } from "../db.js";
import {
  detectActualImageMime,
  MAX_ATTACHMENTS_PER_MESSAGE,
  MAX_RAW_UPLOAD_BYTES,
  MAX_STORED_IMAGE_BYTES,
  optimizeImageBuffer
} from "../sessionAttachments.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("SessionAttachmentStore and HTTP routes", () => {
  it("passes small sharp PNGs untouched, optimizes large/high-res PNGs to WebP, and enforces magic bytes & 4 MB / 15 MB limits", async () => {
    const smallPng = await sharp({
      create: {
        width: 120,
        height: 80,
        channels: 4,
        background: { r: 24, g: 112, b: 220, alpha: 1 }
      }
    })
      .png()
      .toBuffer();

    const smallResult = await optimizeImageBuffer(smallPng, {
      filename: "snippet.png",
      declaredMime: "image/png"
    });
    expect(smallResult.wasOptimized).toBe(false);
    expect(smallResult.mimeType).toBe("image/png");
    expect(smallResult.buffer.equals(smallPng)).toBe(true);

    // Oversized dimensions (> 2560px) trigger resize + metadata-free WebP optimization.
    const largeHiRes = await sharp({
      create: {
        width: 3200,
        height: 1800,
        channels: 3,
        background: { r: 15, g: 23, b: 42 }
      }
    })
      .withMetadata({ exif: { IFD0: { ImageDescription: "Sensitive GPS metadata" } } })
      .jpeg({ quality: 95 })
      .toBuffer();

    const optimized = await optimizeImageBuffer(largeHiRes, {
      filename: "photo.jpg",
      declaredMime: "image/jpeg"
    });
    expect(optimized.buffer.length).toBeLessThanOrEqual(MAX_STORED_IMAGE_BYTES);
    expect(optimized.wasOptimized).toBe(true);
    expect(optimized.mimeType).toBe("image/webp");
    const outMeta = await sharp(optimized.buffer).metadata();
    expect(Math.max(outMeta.width ?? 0, outMeta.height ?? 0)).toBeLessThanOrEqual(2560);
    expect(outMeta.exif).toBeUndefined();

    // Spoofed text bytes claiming .png fail magic-byte validation with 415.
    await expect(
      optimizeImageBuffer(Buffer.from("not-really-a-png"), {
        filename: "spoof.png",
        declaredMime: "image/png"
      })
    ).rejects.toMatchObject({ status: 415 });

    // Raw upload above 15 MB fails immediately with 413.
    const tooLargeBuffer = Buffer.alloc(MAX_RAW_UPLOAD_BYTES + 1, 0x00);
    await expect(optimizeImageBuffer(tooLargeBuffer)).rejects.toMatchObject({ status: 413 });

    // Benign browser extension quirk (e.g. PNG binary named .webp) trusts verified PNG binary bytes.
    const safariQuirkResult = await optimizeImageBuffer(smallPng, {
      filename: "IMG_1622.webp",
      declaredMime: "image/webp"
    });
    expect(safariQuirkResult.mimeType).toBe("image/png");
    expect(safariQuirkResult.extension).toBe(".png");

    // GIF and AVIF/HEIC magic bytes are recognized and transcoded to WebP cleanly.
    const gifBuffer = await sharp({
      create: {
        width: 40,
        height: 40,
        channels: 4,
        background: { r: 80, g: 180, b: 240, alpha: 1 }
      }
    })
      .gif()
      .toBuffer();
    expect(detectActualImageMime(gifBuffer)).toBe("image/gif");
    const transcodedGif = await optimizeImageBuffer(gifBuffer, {
      filename: "anim.gif",
      declaredMime: "image/gif"
    });
    expect(transcodedGif.mimeType).toBe("image/webp");
    expect(transcodedGif.extension).toBe(".webp");
    expect(transcodedGif.wasOptimized).toBe(true);

    // Fake ISO BMFF AVIF and HEIC headers detect cleanly and throw clear 415 if streams are invalid.
    const fakeAvifHeader = Buffer.from("000000186674797061766966000000006d69663161766966", "hex");
    const fakeAvisHeader = Buffer.from("000000186674797061766973000000006d69663161766973", "hex");
    expect(detectActualImageMime(fakeAvifHeader)).toBe("image/avif");
    expect(detectActualImageMime(fakeAvisHeader)).toBe("image/avif");

    const fakeHeicHeader = Buffer.from("000000186674797068656963000000006d69663168656963", "hex");
    expect(detectActualImageMime(fakeHeicHeader)).toBe("image/heic");
    await expect(
      optimizeImageBuffer(fakeHeicHeader, { filename: "IMG_1623.HEIC", declaredMime: "image/heic" })
    ).rejects.toMatchObject({ status: 415 });
  });

  it("uploads, serves, deletes pending drafts, and cleans up session directories on delete", async () => {
    const baseDir = makeTempDir("relay-attach-api-");
    const reposRoot = path.join(baseDir, "repos");
    const attachmentsRoot = path.join(baseDir, "session_attachments");
    fs.mkdirSync(path.join(reposRoot, "alpha", ".git"), { recursive: true });

    const config = {
      ...loadServerConfig({}),
      dbPath: ":memory:",
      reposRoot,
      sessionAttachmentsRoot: attachmentsRoot,
      auth: {
        allowedTailscaleUser: "alice",
        isProduction: false,
        devAuthBypass: true,
        devAuthUser: "alice"
      }
    };
    const db = createDatabase(":memory:");
    const app = createRelayApp({ config, db });

    try {
      const createRes = await app.request("/api/sessions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ repoName: "alpha" })
      });
      expect(createRes.status).toBe(201);
      const { session } = (await createRes.json()) as { session: { id: string } };

      const pngBytes = await sharp({
        create: {
          width: 48,
          height: 48,
          channels: 3,
          background: { r: 220, g: 50, b: 60 }
        }
      })
        .png()
        .toBuffer();

      const form = new FormData();
      form.append("file", new File([new Uint8Array(pngBytes)], "diag.png", { type: "image/png" }));

      const uploadRes = await app.request(`/api/sessions/${session.id}/attachments`, {
        method: "POST",
        body: form
      });
      expect(uploadRes.status).toBe(201);
      const { attachment } = (await uploadRes.json()) as {
        attachment: { id: string; url: string; mimeType: string; sizeBytes: number };
      };
      expect(attachment.mimeType).toBe("image/png");
      expect(attachment.url).toBe(`/api/sessions/${session.id}/attachments/${attachment.id}`);

      const fetchRes = await app.request(attachment.url);
      expect(fetchRes.status).toBe(200);
      expect(fetchRes.headers.get("content-type")).toBe("image/png");
      expect(fetchRes.headers.get("x-content-type-options")).toBe("nosniff");
      const fetchedBytes = Buffer.from(await fetchRes.arrayBuffer());
      expect(fetchedBytes.equals(pngBytes)).toBe(true);

      // Delete pending draft succeeds and removes file.
      const deleteAttRes = await app.request(attachment.url, { method: "DELETE" });
      expect(deleteAttRes.status).toBe(200);
      const afterDeleteGet = await app.request(attachment.url);
      expect(afterDeleteGet.status).toBe(404);

      // Upload another image, bind via SQLite message_attachments, then delete session to verify disk cleanup.
      const form2 = new FormData();
      form2.append("file", new File([new Uint8Array(pngBytes)], "saved.png", { type: "image/png" }));
      const upload2Res = await app.request(`/api/sessions/${session.id}/attachments`, {
        method: "POST",
        body: form2
      });
      const upload2Body = (await upload2Res.json()) as { attachment: { id: string } };
      const msg = db.addMessage({
        sessionId: session.id,
        role: "user",
        content: "Look at this",
        attachmentIds: [upload2Body.attachment.id]
      });
      expect(msg.attachments).toHaveLength(1);

      const hydrated = db.getSession(session.id);
      expect(hydrated?.messages[0]?.attachments?.[0]?.id).toBe(upload2Body.attachment.id);

      // Cannot delete already-bound attachment individually -> 409.
      const boundDelRes = await app.request(
        `/api/sessions/${session.id}/attachments/${upload2Body.attachment.id}`,
        { method: "DELETE" }
      );
      expect(boundDelRes.status).toBe(409);

      // Session directory exists prior to session delete, removed after DELETE /api/sessions/:id.
      const sessionAttDir = path.join(attachmentsRoot, session.id);
      expect(fs.existsSync(sessionAttDir)).toBe(true);
      const delSessionRes = await app.request(`/api/sessions/${session.id}`, { method: "DELETE" });
      expect(delSessionRes.status).toBe(200);
      expect(fs.existsSync(sessionAttDir)).toBe(false);
    } finally {
      db.close();
    }
  });

  it("forwards image attachments via POST /messages into ACP fake-acp multimodal prompt blocks and persists across session reload", async () => {
    const baseDir = makeTempDir("relay-attach-e2e-");
    const reposRoot = path.join(baseDir, "repos");
    const attachmentsRoot = path.join(baseDir, "session_attachments");
    fs.mkdirSync(path.join(reposRoot, "alpha", ".git"), { recursive: true });

    const config = {
      ...loadServerConfig({}),
      dbPath: ":memory:",
      reposRoot,
      sessionAttachmentsRoot: attachmentsRoot,
      runtimeMode: "fake-acp" as const,
      auth: {
        allowedTailscaleUser: "alice",
        isProduction: false,
        devAuthBypass: true,
        devAuthUser: "alice"
      }
    };
    const db = createDatabase(":memory:");
    const app = createRelayApp({ config, db });

    try {
      const createRes = await app.request("/api/sessions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ repoName: "alpha" })
      });
      const { session } = (await createRes.json()) as { session: { id: string } };

      const pngBytes = await sharp({
        create: {
          width: 32,
          height: 32,
          channels: 3,
          background: { r: 40, g: 160, b: 90 }
        }
      })
        .png()
        .toBuffer();

      const form = new FormData();
      form.append("file", new File([new Uint8Array(pngBytes)], "chart.png", { type: "image/png" }));
      const uploadRes = await app.request(`/api/sessions/${session.id}/attachments`, {
        method: "POST",
        body: form
      });
      expect(uploadRes.status).toBe(201);
      const { attachment } = (await uploadRes.json()) as { attachment: { id: string } };

      // Image-only message (empty content string) with attachmentIds is accepted and binds image.
      const msgRes = await app.request(`/api/sessions/${session.id}/messages`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: "", attachmentIds: [attachment.id] })
      });
      expect(msgRes.status).toBe(202);
      const msgBody = (await msgRes.json()) as {
        userMessage: { attachments?: Array<{ id: string; filename: string }> };
      };
      expect(msgBody.userMessage.attachments?.[0]?.filename).toBe("chart.png");

      // Wait briefly for fake-acp turn to complete and verify assistant response saw the image block.
      const deadline = Date.now() + 5000;
      let assistantText = "";
      while (Date.now() < deadline) {
        const pollRes = await app.request(`/api/sessions/${session.id}`);
        const detail = (await pollRes.json()) as {
          messages: Array<{ role: string; content: string; attachments?: Array<{ id: string }> }>;
        };
        const assistant = detail.messages.find((m) => m.role === "assistant");
        if (assistant) {
          assistantText = assistant.content;
          expect(detail.messages[0]?.attachments?.[0]?.id).toBe(attachment.id);
          break;
        }
        await new Promise((r) => setTimeout(r, 40));
      }
      expect(assistantText).toContain("[IMAGES:1:image/png]");

      const capsRes = await app.request("/api/providers/agy/capabilities");
      expect(capsRes.status).toBe(200);
      const caps = (await capsRes.json()) as { supportsImagePrompt?: boolean };
      expect(caps.supportsImagePrompt).toBe(true);
    } finally {
      db.close();
    }
  });

  it("deduplicates identical sha256 uploads within a session and reference-counts disk deletions", async () => {
    const reposRoot = makeTempDir("relay-att-dedup-repos-");
    const attachmentsRoot = makeTempDir("relay-att-dedup-store-");
    fs.mkdirSync(path.join(reposRoot, "alpha", ".git"), { recursive: true });
    const baseConfig = loadServerConfig();
    const config = {
      ...baseConfig,
      reposRoot,
      sessionAttachmentsRoot: attachmentsRoot,
      runtimeMode: "fake-acp" as const,
      auth: {
        allowedTailscaleUser: "alice",
        isProduction: false,
        devAuthBypass: true,
        devAuthUser: "alice"
      }
    };
    const db = createDatabase(":memory:");
    const app = createRelayApp({ config, db });

    try {
      const createRes = await app.request("/api/sessions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ repoName: "alpha" })
      });
      const { session } = (await createRes.json()) as { session: { id: string } };

      const sessionDir = path.join(attachmentsRoot, session.id);

      const pngBytes = await sharp({
        create: {
          width: 40,
          height: 40,
          channels: 3,
          background: { r: 20, g: 120, b: 220 }
        }
      })
        .png()
        .toBuffer();

      // Upload 1: creates pending attachment + 1 file on disk
      const form1 = new FormData();
      form1.append("file", new File([new Uint8Array(pngBytes)], "dup.png", { type: "image/png" }));
      const up1 = await app.request(`/api/sessions/${session.id}/attachments`, {
        method: "POST",
        body: form1
      });
      expect(up1.status).toBe(201);
      const body1 = (await up1.json()) as { attachment: { id: string } };
      expect(fs.readdirSync(sessionDir)).toHaveLength(1);

      // Upload 2 while still pending: returns existing row (200) and still 1 file on disk
      const form2 = new FormData();
      form2.append("file", new File([new Uint8Array(pngBytes)], "dup-again.png", { type: "image/png" }));
      const up2 = await app.request(`/api/sessions/${session.id}/attachments`, {
        method: "POST",
        body: form2
      });
      expect(up2.status).toBe(200);
      const body2 = (await up2.json()) as { attachment: { id: string } };
      expect(body2.attachment.id).toBe(body1.attachment.id);
      expect(fs.readdirSync(sessionDir)).toHaveLength(1);

      // Bind first attachment to a sent message
      const msgRes = await app.request(`/api/sessions/${session.id}/messages`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: "Check image", attachmentIds: [body1.attachment.id] })
      });
      expect(msgRes.status).toBe(202);

      // Wait deterministically for fake-acp turn to settle before next ops
      const turnDeadline = Date.now() + 5000;
      let turnSettled = false;
      while (Date.now() < turnDeadline) {
        const pollRes = await app.request(`/api/sessions/${session.id}`);
        const detail = (await pollRes.json()) as {
          activeTurn: boolean;
          messages: Array<{ role: string }>;
        };
        if (!detail.activeTurn && detail.messages.some((m) => m.role === "assistant")) {
          turnSettled = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 40));
      }
      expect(turnSettled).toBe(true);

      // Upload 3 after binding: creates new pending ID pointing at SAME stored file (still 1 file)
      const form3 = new FormData();
      form3.append("file", new File([new Uint8Array(pngBytes)], "dup-3.png", { type: "image/png" }));
      const up3 = await app.request(`/api/sessions/${session.id}/attachments`, {
        method: "POST",
        body: form3
      });
      expect(up3.status).toBe(201);
      const body3 = (await up3.json()) as { attachment: { id: string } };
      expect(body3.attachment.id).not.toBe(body1.attachment.id);
      expect(fs.readdirSync(sessionDir)).toHaveLength(1);

      // Delete pending up3: bound attachment still references stored_name -> file stays on disk!
      const del3 = await app.request(`/api/sessions/${session.id}/attachments/${body3.attachment.id}`, {
        method: "DELETE"
      });
      expect(del3.status).toBe(200);
      expect(fs.readdirSync(sessionDir)).toHaveLength(1);

      const getCommitted = await app.request(
        `/api/sessions/${session.id}/attachments/${body1.attachment.id}`
      );
      expect(getCommitted.status).toBe(200);

      // Upload a unique second image as pending, then delete it (ref count hits 0 -> removed from disk)
      const uniquePng = await sharp({
        create: {
          width: 32,
          height: 32,
          channels: 3,
          background: { r: 220, g: 50, b: 60 }
        }
      })
        .png()
        .toBuffer();
      const form4 = new FormData();
      form4.append("file", new File([new Uint8Array(uniquePng)], "temp.png", { type: "image/png" }));
      const up4 = await app.request(`/api/sessions/${session.id}/attachments`, {
        method: "POST",
        body: form4
      });
      expect(up4.status).toBe(201);
      const body4 = (await up4.json()) as { attachment: { id: string } };
      expect(fs.readdirSync(sessionDir)).toHaveLength(2);

      const del4 = await app.request(`/api/sessions/${session.id}/attachments/${body4.attachment.id}`, {
        method: "DELETE"
      });
      expect(del4.status).toBe(200);
      expect(fs.readdirSync(sessionDir)).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  it("allows up to 20 image attachments per message (e.g. 6 images) and rejects 21", async () => {
    expect(MAX_ATTACHMENTS_PER_MESSAGE).toBe(20);

    const reposRoot = makeTempDir("relay-att-limit-repos-");
    const attachmentsRoot = makeTempDir("relay-att-limit-store-");
    fs.mkdirSync(path.join(reposRoot, "alpha", ".git"), { recursive: true });
    const config = {
      ...loadServerConfig({}),
      dbPath: ":memory:",
      reposRoot,
      sessionAttachmentsRoot: attachmentsRoot,
      runtimeMode: "fake-acp" as const,
      auth: {
        allowedTailscaleUser: "alice",
        isProduction: false,
        devAuthBypass: true,
        devAuthUser: "alice"
      }
    };
    const db = createDatabase(":memory:");
    const app = createRelayApp({ config, db });

    try {
      const createRes = await app.request("/api/sessions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ repoName: "alpha" })
      });
      const { session } = (await createRes.json()) as { session: { id: string } };

      const attachmentIds: string[] = [];
      for (let i = 0; i < 6; i += 1) {
        const pngBytes = await sharp({
          create: {
            width: 24,
            height: 24,
            channels: 3,
            background: { r: 20 + i * 30, g: 100, b: 180 }
          }
        })
          .png()
          .toBuffer();
        const form = new FormData();
        form.append("file", new File([new Uint8Array(pngBytes)], `img-${i}.png`, { type: "image/png" }));
        const upRes = await app.request(`/api/sessions/${session.id}/attachments`, {
          method: "POST",
          body: form
        });
        expect(upRes.status).toBe(201);
        const body = (await upRes.json()) as { attachment: { id: string } };
        attachmentIds.push(body.attachment.id);
      }

      const okRes = await app.request(`/api/sessions/${session.id}/messages`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: "Inspect all 6 screenshots", attachmentIds })
      });
      expect(okRes.status).toBe(202);

      // Wait for fake-acp turn to settle before closing db.
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        const pollRes = await app.request(`/api/sessions/${session.id}`);
        const detail = (await pollRes.json()) as { activeTurn: boolean; messages: Array<{ role: string }> };
        if (!detail.activeTurn && detail.messages.some((m) => m.role === "assistant")) {
          break;
        }
        await new Promise((r) => setTimeout(r, 40));
      }

      const tooManyIds = Array.from({ length: 21 }, (_, idx) => `fake-att-${idx + 1}`);
      const failRes = await app.request(`/api/sessions/${session.id}/messages`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: "Too many images", attachmentIds: tooManyIds })
      });
      expect(failRes.status).toBe(400);
      const errBody = (await failRes.json()) as { message: string };
      expect(errBody.message).toContain("At most 20 image attachments");
    } finally {
      db.close();
    }
  });
});
