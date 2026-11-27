# Phase 9 Spec: Interactive Media Lightbox, Multimodal Chat Images (ACP + Persistence), Layered Keyboard UX, and Virtualized High-Contrast Explorer

- **Target Modules:** `package.json`, `src/shared/chat.ts`, `src/server/sessionAttachments.ts`, `src/server/db.ts`, `src/server/acpRuntime.ts`, `src/server/sandboxLauncher.ts`, `src/server/app.ts`, `src/server/config.ts`, `src/server/repoExplorer.ts`, `scripts/fake-acp-agent.mjs`, `src/web/icons.tsx`, `src/web/FileTypeIcon.tsx`, `src/web/MediaLightbox.tsx`, `src/web/MermaidBlock.tsx`, `src/web/keyboardLayers.ts`, `src/web/InteractiveCards.tsx`, `src/web/DrawerSheet.tsx`, `src/web/ArtifactsDrawer.tsx`, `src/web/MessageTurnItem.tsx`, `src/web/imageOptimizer.ts`, `src/web/ChatWorkspace.tsx`, `src/web/chatClient.ts`, `src/web/WorkspaceFilesSidebar.tsx`, `src/web/CodeMirrorViewer.tsx`, `src/web/WorkspaceEditorView.tsx`
- **Status:** In Progress — PR Branch (`feat/phase-9-media-lightbox-images-keyboard-explorer`)

---

## 1. Executive Summary & Deep-Module Architecture (`/codebase-design`)

Phase 9 brings four interrelated capabilities to System Relay Agent while consolidating UI overlay controls, media persistence, keyboard interactions, and large-tree/editor rendering behind **four deep modules** rather than scattering state and `window.addEventListener` handlers across callers:

1. **Deep Module 1 — `MediaLightbox` + Compact Icon `MermaidBlock`:** Provides one reusable full-viewport zoomable & pointer-pannable inspection **Module** shared across Mermaid diagrams, sent/historical message image thumbnails, and draft composer attachments, while shrinking Mermaid header controls into mobile-friendly icons and making diagrams click-to-open.
2. **Deep Module 2 — `SessionAttachmentStore` + Multimodal ACP Prompt Seam:** Mirrors Antigravity's native image understanding in the cloud relay: validates, persists on disk (`workspace/session_attachments/<sessionId>/`), indexes in SQLite `v9` (`message_attachments`), serves via authenticated session routes, negotiates ACP `promptCapabilities.image` to transmit `{ type: "image", mimeType, data }` `ContentBlock`s alongside text (with a read-only sandbox mount fallback when an agent does not advertise `promptCapabilities.image`), and renders persisted images in past conversations.
3. **Deep Module 3 — `keyboardLayers` (`useEscapeLayer` + Hotkey Controller):** Replaces competing global `Escape` listeners with a LIFO layer stack (closing only the topmost overlay: Lightbox → Modal/Popover → Right Drawer) and adds responsive keyboard / WAC (`When Actionable / Card`) workflows to `PermissionCard` (`Enter`/`1`/`2`/`3`/`4` with inline "Deny & instruct"), `QuestionCard` (`1`–`9`/`Enter`), `MediaLightbox` (`+`/`-`/`0`), and global navigation (`Cmd/Ctrl+B`, `Cmd/Ctrl+Shift+O`).
4. **Deep Module 4 — `VirtualizedFileTree` (`@tanstack/react-virtual`) + Auto-Reveal + VS Code Explorer/Dark+ Theme:** Adapts VS Code / Antigravity's flattened virtualized `AbstractTree` pattern so large repositories (thousands of files) render only visible DOM rows with zero sluggishness, automatically expands ancestor folders and smooth-scrolls/focuses the active file upon navigation, upgrades folder/language file icons (`FileTypeIcon`) and contrast, and replaces the low-contrast gray read-only editor theme with a crisp VS Code Dark+ theme plus `@codemirror/legacy-modes` (Ruby, YAML, SQL, Shell, Go, Rust, Dockerfile, etc.).

### Deep-Module Vocabulary & Structural Principles

Using the `/codebase-design` vocabulary:
- **Module:** Self-contained vertical slice (`MediaLightbox`, `SessionAttachmentStore`, `keyboardLayers`, `VirtualizedFileTree` / `CodeMirrorViewer`) encapsulating complex pointer math, binary validation/ACP encoding, LIFO key dispatch, or flattened tree virtualization behind a minimal contract.
- **Interface:** The full contract callers and tests depend on—type signatures plus ordering invariants, error statuses (`400`/`413`/`415`), capability-fallback rules, auto-reveal invariants, and editable-target guards.
- **Implementation:** Encapsulated internals (pointer-capture pan inertia, magic-byte inspection + disk cleanup, layer priority registration, flattened virtual row projection + ancestor hydration).
- **Depth & Leverage:** One `MediaLightbox` implementation serves N callers (Mermaid SVG blocks, historical user images, draft image previews); one `SessionAttachmentStore` feeds HTTP routes, SQLite hydration, Docker mounts, and ACP prompt encoding; one `useEscapeLayer` stack guarantees deterministic dismissal across every drawer, popover, and modal; one virtualized flat-tree model scales across both primary repos and attached resources.
- **Seam & Adapter:**
  - At the **ACP Prompt Seam** (`RunTurnInput.images` in `src/server/acpRuntime.ts`), the adapter adapts behavior cleanly based on `agentCapabilities.promptCapabilities.image` without any protocol logic leaking into `app.ts` or React state.
  - At the **Lightbox Media Seam** (`MediaLightboxMedia` discriminated union), SVG strings (`MermaidBlock`) and raster image URLs (`MessageTurnItem`, composer previews) adapt to one shared zoom/pan viewport.
  - At the **Explorer Tree & Viewer Seam** (`WorkspaceFilesSidebar` + `CodeMirrorViewer`), directory expansion/reveal and Dark+ syntax highlighting stay decoupled from parent `WorkspaceEditorView` state.
- **Locality:** Future changes to supported image formats, zoom bounds, pan physics, hotkey priority ordering, tree row height/icons, or editor colors happen in a single module rather than across 6 components.

### Architecture & Seams Diagram

```mermaid
flowchart LR
  subgraph Web["Web Client Modules"]
    direction TB
    Mermaid["MermaidBlock\n(compact icon bar + SVG click)"]
    Turn["MessageTurnItem + Composer\n(paste / drop / picker + history thumbnails)"]
    Cards["PermissionCard & QuestionCard\n(1/2/3/4 hotkeys + inline option 4)"]
    Files["Deep Module 4a: WorkspaceFilesSidebar\n(@tanstack/react-virtual flat tree + auto-reveal + FileTypeIcon)"]
    Editor["Deep Module 4b: CodeMirrorViewer\n(VS Code Dark+ high-contrast + legacy-modes)"]
    Lightbox["Deep Module 1: MediaLightbox\n(zoom 0.5x-4x + pointer-capture pan)"]
    KeyStack["Deep Module 3: keyboardLayers\n(LIFO Escape stack + isEditableTarget)"]

    Mermaid -->|"MediaLightboxMedia (svg)"| Lightbox
    Turn -->|"MediaLightboxMedia (image)"| Lightbox
    Lightbox -->|"useEscapeLayer (priority 300)"| KeyStack
    Cards -->|"priority 50 + number/Enter hotkeys"| KeyStack
    Files -->|"select file / activeFileKey reveal"| Editor
  end

  subgraph Server["Host Relay & Sandbox Seam"]
    direction TB
    Routes["HTTP Routes\nPOST/GET/DELETE /api/sessions/:id/attachments"]
    Store["Deep Module 2: SessionAttachmentStore\n(magic bytes + disk + SQLite v9 + cascade delete)"]
    Runtime["ACP Prompt Seam: LiveAcpConnection\n(promptCapabilities.image check -> image ContentBlock or fallback path)"]
    Sandbox["Docker Sandbox Adapter\n(/workspace/session_attachments:ro)"]

    Turn -->|"multipart / image URL"| Routes
    Routes --> Store
    Store -->|"images: base64 + containerPath"| Runtime
    Store -->|"per-session host dir"| Sandbox
  end
```

---

## 2. Finalized User Decisions

| Area | Decision | Behavior Specification |
| :--- | :--- | :--- |
| **Option 4 on `PermissionCard`** | **Inline quick-input inside `PermissionCard`** | Pressing `4` or clicking `4 · Other` opens an inline compact text input right inside `PermissionCard` and auto-focuses it. Pressing `Enter` denies the tool call (`deny`) and immediately submits (or queues if needed until turn settles) the typed follow-up instruction as the next user message. Pressing `Escape` inside that inline input closes only the inline input and keeps `PermissionCard` open. |
| **Composer Image Inputs** | **All three: Paste + Drag & Drop + Image icon button** | Users can attach via `Cmd/Ctrl+V` clipboard paste, dragging/dropping image files onto the composer surface, or clicking the Picture/Image icon button (`+` / Image icon). Limits: **up to 4 images per message**, **4 MB max stored/wire size per image (auto-optimized from raw inputs up to 15 MB)**, **PNG / JPEG / WebP** only. |
| **Image Size Cap & Quality Optimization** | **Dual-layer (Client Canvas + Server `sharp` fallback), Adaptive High-Quality WebP** | Accept raw images up to **15 MB** and enforce a strict **4 MB (`4 * 1024 * 1024`)** final stored/ACP payload cap (`413` if raw `> 15 MB` or still `> 4 MB` after optimization). Skip re-encoding when `<= 512 KiB` and longest edge `<= 2560px` to preserve sharp small screenshots losslessly. Otherwise cap longest edge at `2560px` (`withoutEnlargement`) and encode WebP at `quality: 0.90` (stepping down `0.85 → 0.80 → 0.72`, then `2048px` at `0.80 → 0.72` only if `> 4 MB`). If the original is already `<= 4 MB` and optimization saves `< 10%`, keep the original bytes untouched. Auto-orient EXIF and strip sensitive metadata on re-encoded outputs. |
| **Provider Image Capability Fallback** | **Persist + read-only sandbox mount + prompt path fallback** | When `agentCapabilities.promptCapabilities?.image !== true`, the server still persists the attachment and mounts `<sessionAttachmentsRoot>/<sessionId>` at `/workspace/session_attachments:ro`, omits ACP `{ type: "image" }` blocks (preventing `-32602` rejections), appends container file paths (`/workspace/session_attachments/<storedName>`) to `promptText`, and shows a non-blocking subtle info notice in the composer. |
| **Keyboard / WAC Interactions** | **All four layers & shortcut groups** | 1. Topmost-layer `Escape` LIFO stack (Lightbox → Modal/Popover → `ArtifactsDrawer` / `DrawerSheet`).<br>2. `PermissionCard` hotkeys (`Enter`/`1`/`2`/`3`/`4`) with subtle keycap badges.<br>3. `QuestionCard` hotkeys (`1`–`9` toggle option, `Enter` submit when not editing free text).<br>4. Lightbox zoom hotkeys (`+`/`=` zoom in, `-` zoom out, `0` reset) and global `Cmd/Ctrl+B` (toggle sidebar) & `Cmd/Ctrl+Shift+O` (new session). |

---

## 3. Deep Module 1: `MediaLightbox` & Compact Icon `MermaidBlock`

### 3.1 `MediaLightbox` (`src/web/MediaLightbox.tsx`)

Lazy-loaded from `MermaidBlock`, `MessageTurnItem`, and composer previews so the initial main Vite entry stays strictly `< 120 kB`.

#### Interface
```typescript
export type MediaLightboxMedia =
  | { kind: "svg"; svg: string; svgSource?: string }
  | { kind: "image"; src: string; alt: string };

export interface MediaLightboxProps {
  open: boolean;
  onClose: () => void;
  title: string;
  media: MediaLightboxMedia;
  onCopy?: () => void;
  copied?: boolean;
  onDownload?: () => void;
}
```

#### Hidden Implementation Details
- **Pointer-Capture Drag-to-Pan + Multi-Modal Zoom:**
  - State: `{ zoom: number; panX: number; panY: number; isPanning: boolean }`, clamped to `zoom ∈ [0.5, 4.0]`.
  - **Mouse / Touch Drag:** Attach `onPointerDown`, `onPointerMove`, `onPointerUp`, and `onPointerCancel` on the viewport canvas (`touch-action: none` so touch-drag pans the canvas smoothly instead of fighting page scroll). Call `setPointerCapture(event.pointerId)` on pointer down, track `(clientX, clientY)` delta, and update `(panX, panY)` on move.
  - **Cursor Affordance:** `cursor-grab` when open and hoverable (even at `1x` if pannable, or whenever pointer panning is active/available — making `cursor-grab` default on the interactive stage and `cursor-grabbing` while actively dragging).
  - **Wheel & Double-Click:** Wheel event (`ctrlKey` pinch or scroll wheel on the viewport) zooms smoothly around center in `0.25` increments (`±0.25`); double-clicking toggles between `1x` (centered) and `2x` zoom.
- **Antigravity-Style Floating Chrome:**
  - **Top-right circular icon cluster:** Copy (optional, shown when `onCopy` is provided), Download (optional, shown when `onDownload` is provided), and Close (`X`, always shown, `aria-label="Close lightbox"`).
  - **Top-left subtle title pill:** Displays `title` cleanly on desktop and truncates cleanly on mobile.
  - **Bottom-center floating zoom pill:** Translucent pill (`rounded-full border border-zinc-700/80 bg-zinc-900/90 backdrop-blur`) with `[ - ]`, clickable `[ 100% ]` (resets zoom to `1` and pan to `(0, 0)`), and `[ + ]`.
- **Keyboard Integration:**
  - Registers with `useEscapeLayer(open, onClose, 300)` so `Escape` closes only the lightbox when open above anything else.
  - Listens for `+`/`=` (zoom in), `-`/`_` (zoom out), and `0` (reset zoom & pan) while open and `!isEditableTarget(e.target)`.

### 3.2 `MermaidBlock` (`src/web/MermaidBlock.tsx`) & Icon Upgrades (`src/web/icons.tsx`)

- **Click-to-Open Lightbox:** Clicking anywhere on the rendered `.mermaid-svg-container` opens `MediaLightbox` with `{ kind: "svg", svg, svgSource: normalizedCode }` and hover affordance (`cursor-zoom-in`). Ignore clicks if user is dragging/selecting text inside the SVG (`window.getSelection()?.toString()`).
- **Compact Mobile-Friendly Icon Header:**
  - Replace the 5 verbose text buttons (`Diagram`, `Source`, `Zoom`, `Download SVG`, `Copy`) with compact `IconButton`s (`min-h-8 min-w-8 sm:min-h-7 sm:min-w-7`) matching Phase 8's icon grammar while **preserving exact `aria-label` attributes** (`"Show diagram"`, `"Show source"`, `"Zoom diagram"`, `"Download SVG"`, `"Copy Mermaid source"` — or `"Diagram"`, `"Source"`, etc. where tests assert accessible names).
  - *Implementation note:* Verify `src/web/__tests__/MarkdownContent.test.tsx` (or Mermaid tests) so existing accessible button queries keep passing cleanly.
- **New Icons in `src/web/icons.tsx`:**
  - `CodeIcon`, `EyeIcon` (or `GitFork`/`Workflow` diagram icon), `MaximizeIcon`, `DownloadIcon`, `CopyIcon`, `CheckIcon`, `ImageIcon`, `ZoomInIcon`, `ZoomOutIcon`.

---

## 4. Deep Module 2: `SessionAttachmentStore` & Multimodal ACP Prompt Seam

### 4.1 How Antigravity Native Image Context Maps to Cloud Relay

In Antigravity and the **Agent Client Protocol (ACP)**, multimodal turns work in three coordinated steps:
1. **`initialize` Capability Negotiation:** The agent returns `agentCapabilities.promptCapabilities`. When `promptCapabilities.image === true`, the agent natively accepts image blocks inline inside `session/prompt`.
2. **Multimodal `session/prompt` Request:** Instead of `[ { type: "text", text } ]`, the client sends:
   ```json
   {
     "sessionId": "...",
     "prompt": [
       { "type": "text", "text": "..." },
       { "type": "image", "mimeType": "image/png", "data": "<base64>" }
     ]
   }
   ```
3. **Past-Session Visual History:** Antigravity persists uploaded user images under its session storage directory on disk and rehydrates historical messages alongside text. Cloud Relay mirrors this via `<sessionAttachmentsRoot>/<sessionId>/` + SQLite `message_attachments` + authenticated HTTP serving.

### 4.2 Shared Contracts (`src/shared/chat.ts`)

```typescript
export interface MessageAttachmentRecord {
  id: string;
  sessionId: string;
  messageId: string | null;
  filename: string;
  mimeType: "image/png" | "image/jpeg" | "image/webp";
  sizeBytes: number;
  url: string; // e.g. /api/sessions/<sessionId>/attachments/<id>
  createdAt: string;
}

export interface ChatMessage {
  id: string;
  sessionId: string;
  role: ChatRole;
  content: string;
  attachments?: MessageAttachmentRecord[];
  createdAt: string;
}

export interface SendMessageRequest {
  content: string;
  attachmentIds?: string[];
}

export interface UploadSessionAttachmentResponse {
  attachment: MessageAttachmentRecord;
}
```
Also extend `ProviderCapabilitiesResponse` (optional field or preserved inside existing `agentCapabilities`) so the UI can cleanly inspect `supportsImagePrompt: Boolean(agentCapabilities?.promptCapabilities?.image)`.

### 4.3 Host Storage & Adaptive Optimization Module (`src/server/sessionAttachments.ts`)

- **Configuration (`src/server/config.ts`):** Add `sessionAttachmentsRoot` (default `./workspace/session_attachments`, env `SESSION_ATTACHMENTS_ROOT`).
- **Validation & Cap Constants:**
  - `MAX_RAW_UPLOAD_BYTES = 15 * 1024 * 1024` (15 MB raw input ceiling; oversized requests immediately return HTTP `413 payload_too_large`).
  - `MAX_STORED_IMAGE_BYTES = 4 * 1024 * 1024` (4 MB strict final stored & ACP wire cap).
  - `MAX_ATTACHMENTS_PER_MESSAGE = 4` → exceeding returns HTTP `400 bad_request`.
  - Accepted MIME / extensions: `.png` (`image/png`), `.jpg`/`.jpeg` (`image/jpeg`), `.webp` (`image/webp`).
  - Magic-byte inspection (reusing/sharing the signature checks from `src/server/documents.ts`):
    - PNG: `89 50 4E 47 0D 0A 1A 0A`
    - JPEG: `FF D8 FF`
    - WebP: `RIFF....WEBP`
    - Mismatched extension/declared MIME vs actual magic bytes → HTTP `415 unsupported_media_type`.
- **Server-Side Fallback Optimization (`optimizeImageBuffer(buffer, mimeType)` via `sharp`):**
  - Guarantees direct API callers and older browsers still produce compact, high-quality files `<= 4 MB` (and strips sensitive GPS/EXIF metadata while honoring EXIF orientation via `.rotate()`):
    1. Inspect metadata (`width`, `height`, format).
    2. **Lossless fast-path:** If `buffer.length <= 512 * 1024` and `Math.max(width, height) <= 2560`, return original bytes unchanged (zero quality loss for crisp small screenshots/diagrams).
    3. **Adaptive High-Quality WebP ladder:** Resize (`fit: "inside"`, `withoutEnlargement: true`, max edge `2560px`) and encode WebP at `quality: 0.90` (`effort: 4`). If result is still `> 4 MB`, step down `(0.85 → 0.80 → 0.72)`, then `(2048px, 0.80 → 0.72)` until `<= 4 MB`.
    4. **Preserve-better-original guard:** If original `buffer.length <= 4 MB` and optimized output saves `< 10%` (`optimized.length > buffer.length * 0.90`), keep original bytes; update `mimeType` & stored extension to `image/webp` / `.webp` when WebP output is kept.
    5. If final bytes still exceed `4 MB` → throw `413 payload_too_large`.
  - *Docker note:* `docker/proxy.Dockerfile` builds its own minimal standalone `package.json`, so adding `sharp` to root `package.json` only touches the host server build and never breaks or bloats the proxy image.
- **Path Sanitization & Disk Lifecycle:**
  - Strip directory components, assign `<attachmentId>.<ext>` as `stored_name` on disk while preserving sanitized display `filename`.
  - Files stored at `<sessionAttachmentsRoot>/<sessionId>/<attachmentId>.<ext>`.
  - `deleteSessionDirectory(sessionId)`: removes `<sessionAttachmentsRoot>/<sessionId>` recursively when a session is deleted (`DELETE /api/sessions/:id`).
  - `deleteAttachmentFile(sessionId, storedName)`: removes individual unattached draft attachment when `DELETE /api/sessions/:id/attachments/:attachmentId` is called.
  - `loadTurnImages(records)`: reads binary from disk and returns `{ mimeType, dataBase64, filename, containerPath: "/workspace/session_attachments/" + storedName }`.

### 4.4 SQLite Schema `v9` (`src/server/db.ts`)

- Bump `CURRENT_SCHEMA_VERSION` from `"8"` to `"9"`.
- Add `message_attachments` table:
  ```sql
  CREATE TABLE IF NOT EXISTS message_attachments (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    message_id TEXT NULL REFERENCES messages(id) ON DELETE CASCADE,
    filename TEXT NOT NULL,
    stored_name TEXT NOT NULL,
    mime_type TEXT NOT NULL,
    size_bytes INTEGER NOT NULL,
    sha256 TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_message_attachments_session_msg
    ON message_attachments(session_id, message_id, created_at);
  ```
- DB methods:
  - `createPendingAttachment(...)` (`message_id = NULL`).
  - `bindAttachmentsToMessage(sessionId, messageId, attachmentIds)` (verifies all IDs belong to `sessionId` and are still unattached `message_id IS NULL`; rejects if `> 4` or missing/cross-session).
  - `getAttachment(sessionId, attachmentId)`.
  - `deletePendingAttachment(sessionId, attachmentId)`.
  - In `getSession(sessionId)`: batch-load all rows in `message_attachments` where `session_id = ? AND message_id IS NOT NULL`, group by `message_id`, and populate `message.attachments` when non-empty.
- Update `schema_version` test assertions in `src/server/__tests__/session-store.test.ts` (`"8"` → `"9"`).

### 4.5 HTTP Endpoints (`src/server/app.ts`)

- `POST /api/sessions/:id/attachments`
  - Accepts `multipart/form-data` (`file` field via standard Fetch `await c.req.formData()`).
  - Validates session existence (`404`), size (`413`), magic bytes (`415`), writes file to `<sessionAttachmentsRoot>/<sessionId>/`, inserts DB row (`message_id = NULL`), and returns `201 Created` with `{ attachment: MessageAttachmentRecord }`.
- `GET /api/sessions/:id/attachments/:attachmentId`
  - Verifies session + DB record (`404` if missing), streams bytes from disk with `Content-Type: <mimeType>`, `X-Content-Type-Options: nosniff`, `Cache-Control: private, max-age=3600`.
- `DELETE /api/sessions/:id/attachments/:attachmentId`
  - Allows deleting an unattached draft upload (`message_id IS NULL`); returns `409` if already committed to a message.
- `POST /api/sessions/:id/messages`
  - Accepts `{ content: string, attachmentIds?: string[] }`.
  - Allows empty `content` ONLY if `attachmentIds.length > 0` (normalizes empty text alongside images to `"Please inspect the attached image(s)."` when forwarding to ACP, while preserving user-visible text cleanly).
  - Binds `attachmentIds` to the persisted user message inside SQLite before starting the turn, broadcasts/saves attachments with the message, and passes resolved image payloads into `runtime.runTurn({ ..., images })`.
- `DELETE /api/sessions/:id`
  - Calls `attachmentStore.deleteSessionDirectory(sessionId)` alongside deleting the SQLite session row.

### 4.6 Multimodal ACP Prompt Seam & Sandbox Mount (`src/server/acpRuntime.ts`, `src/server/sandboxLauncher.ts`, `scripts/fake-acp-agent.mjs`)

- **`RunTurnInput` extension (`src/server/acpRuntime.ts`):**
  ```typescript
  export interface TurnImageAttachment {
    mimeType: "image/png" | "image/jpeg" | "image/webp";
    dataBase64: string;
    filename: string;
    containerPath: string;
  }
  // On RunTurnInput:
  images?: TurnImageAttachment[];
  ```
- **Prompt Content Block Encoding (`LiveAcpConnection.executeTurn`):**
  - Check `const supportsImagePrompt = isPlainRecord(this.agentCapabilities.promptCapabilities) && this.agentCapabilities.promptCapabilities.image === true;`.
  - **When `supportsImagePrompt === true` and `input.images?.length`:**
    - Send multimodal ACP `prompt` array:
      ```typescript
      const contentBlocks: Array<Record<string, unknown>> = [
        { type: "text", text: promptText },
        ...input.images.map((img) => ({
          type: "image",
          mimeType: img.mimeType,
          data: img.dataBase64
        }))
      ];
      ```
  - **Fallback when `supportsImagePrompt !== true` and `input.images?.length`:**
    - Omit `{ type: "image" }` blocks so non-vision ACP providers do not reject with `-32602`.
    - Append read-only container paths to `promptText` via `formatPromptWithContext`:
      ```text
      Attached images (read-only files in sandbox; vision prompt blocks unavailable for this provider):
      - screenshot.png: /workspace/session_attachments/<storedName>
      ```
- **Per-Session Sandbox Read-Only Mount (`src/server/sandboxLauncher.ts`):**
  - Add optional `sessionId?: string` and `sessionAttachmentsRoot?: string` to `SandboxTarget` / `DockerSandboxOptions` (passed through from `sandboxLauncher` / `sessionPool`).
  - When `sessionAttachmentsRoot` and `sessionId` are set, ensure `<sessionAttachmentsRoot>/<sessionId>` exists and mount it read-only:
    `-v <sessionAttachmentsRoot>/<sessionId>:/workspace/session_attachments:ro`.
  - Strictly per-session so one session container can never read another session's uploaded images.
- **Fake ACP Agent (`scripts/fake-acp-agent.mjs`):**
  - Advertise `agentCapabilities: { promptCapabilities: { image: true } }` (can be toggled off via `[NO_IMAGE_CAP]` or env for fallback tests).
  - Echo `[IMAGES: N <mime1,mime2>]` in the streamed response when image content blocks arrive in `session/prompt`, enabling full end-to-end integration tests.

### 4.7 Frontend Client Image Optimizer, Composer & History (`src/web/imageOptimizer.ts`, `src/web/ChatWorkspace.tsx`, `src/web/MessageTurnItem.tsx`, `src/web/chatClient.ts`)

- **Client-Side Adaptive Optimizer (`src/web/imageOptimizer.ts`):**
  - Exposes one deep helper `optimizeImageForUpload(file: File): Promise<{ file: File; originalBytes: number; optimizedBytes: number; wasOptimized: boolean }>`.
  - Pre-checks extension/type (`image/png`, `image/jpeg`, `image/webp`) and raw ceiling (`<= 15 MB`) immediately before decoding.
  - Uses `createImageBitmap(file)` (honoring orientation) + `<canvas>` export (`image/webp`, falling back to `image/jpeg` if a headless/legacy canvas returns null) with the exact adaptive ladder:
    - Skip if `file.size <= 512 KiB` and `Math.max(width, height) <= 2560px`.
    - Resize longest edge to `2560px` and try WebP `0.90` (stepping `0.85 → 0.80 → 0.72`, then `2048px` at `0.80 → 0.72` if still `> 4 MB`).
    - If original `file.size <= 4 MB` and savings `< 10%`, return the original `File` untouched.
    - Reject cleanly if the final image still exceeds `4 MB` (`"Image exceeds the 4 MB limit even after optimization."`).
- **`src/web/chatClient.ts`:**
  - `uploadSessionAttachment(sessionId, file): Promise<MessageAttachmentRecord>` (runs `optimizeImageForUpload(file)` or receives optimized file, then POSTs `FormData`).
  - `deleteSessionAttachment(sessionId, attachmentId): Promise<void>`.
  - Update `sendSessionMessage(sessionId, content, attachmentIds?)` to include `attachmentIds` when non-empty.
- **Composer (`src/web/ChatWorkspace.tsx`):**
  - Hidden `<input type="file" accept="image/png,image/jpeg,image/webp" multiple />` triggered by an **Image icon button** (`ImageIcon`, `aria-label="Attach image"`).
  - **Paste handler (`onPaste` on composer `<textarea>`):** reads `clipboardData.items` / `clipboardData.files` for `image/*`; prevents default only when image files are present and uploads them immediately.
  - **Drag-and-drop handlers (`onDragEnter`, `onDragOver`, `onDragLeave`, `onDrop` on composer container):** displays a crisp sky-blue drop border (`Drop images to attach (PNG, JPEG, WebP)`) and uploads dropped images.
  - **Draft Attachment Strip:** displays small rounded thumbnails with filename tooltip, subtle compression summary (`6.2 MB → 1.1 MB` or `420 KB`), upload spinner / error badge, click-to-preview in `MediaLightbox`, and remove `×` button (calling `DELETE /api/sessions/:id/attachments/:id` and clearing from draft state). Disables adding beyond 4 images per message and enforces `4 MB max (auto-optimizes raw files up to 15 MB)`.
  - **Capability Notice:** when `draftAttachments.length > 0` and active provider capabilities do NOT advertise `promptCapabilities.image === true`, render a subtle muted info hint (`"Active provider does not advertise native vision input — images will be mounted read-only in sandbox."`).
  - **Send button guard:** enabled when `!isSending && (promptInput.trim().length > 0 || uploadedDraftIds.length > 0)` while no draft upload is still in flight.
- **Historical & Newly Sent Turns (`src/web/MessageTurnItem.tsx`):**
  - User message bubbles display attached images in a compact responsive thumbnail grid above/below the prompt text (`<img>` with `loading="lazy"`, `max-h-40 rounded-xl border border-zinc-700/70 object-cover cursor-zoom-in`).
  - Clicking any thumbnail opens `MediaLightbox` (`media: { kind: "image", src: attachment.url, alt: attachment.filename }`, with `onDownload` triggering file download).

---

## 5. Deep Module 3: Layered Keyboard Controller & WAC Hotkeys

### 5.1 `keyboardLayers.ts` (`src/web/keyboardLayers.ts`)

#### Interface
```typescript
export function isEditableTarget(target: EventTarget | null): boolean;

/**
 * Registers a dismissal handler onto a shared LIFO Escape stack.
 * When Escape is pressed, ONLY the highest-priority (and most recently opened
 * on tie) active layer handles the event and stops other Escape handlers.
 */
export function useEscapeLayer(
  active: boolean,
  onClose: () => void,
  priority?: number
): void;

/**
 * Returns true if no modal/overlay layer at or above `minPriority` is open.
 * Prevents background PermissionCard/QuestionCard hotkeys from firing behind a Lightbox or Modal.
 */
export function useHasBlockingOverlay(minPriority?: number): boolean;
```

#### Layer Priorities
| Priority | UI Surfaces |
| :--- | :--- |
| `400` | Inline confirmation / quick-input inside an active card (`PermissionCard` Option 4 input) |
| `300` | `MediaLightbox` (Diagram / Image zoom popup) |
| `200` | `NewSessionModal`, `WorkspaceScopePopover`, `GitHubActionSheet` |
| `100` | Right drawers (`ArtifactsDrawer`, `DrawerSheet`) |

Every existing drawer/modal (`MediaLightbox`, `ArtifactsDrawer`, `DrawerSheet`, `NewSessionModal`, `WorkspaceScopePopover`) swaps its ad-hoc `window.addEventListener("keydown")` Escape handler for `useEscapeLayer(open, onClose, priority)` so pressing `Escape` dismisses cleanly **one layer at a time**.

### 5.2 `PermissionCard` & `QuestionCard` WAC Hotkeys (`src/web/InteractiveCards.tsx`, `src/web/ChatWorkspace.tsx`)

- **`PermissionCard` Enhancements:**
  - Props extended with optional `onDenyAndInstruct?: (approvalId: string, instruction: string) => void`.
  - Add 4th button/action:
    - **`1` · `Approve`** (`Enter` or `1`)
    - **`2` · `Approve for Session`** (`2`, shown when `approval.tier === 1`)
    - **`3` · `Deny`** (`3`)
    - **`4` · `Other…`** (`4`, toggles inline compact quick-input: `<input placeholder="Tell the agent what to do instead…" />` + `Send` button).
  - Preserves exact accessible button names (`Approve`, `Approve for Session`, `Deny`) and `Tier N Approval` label for existing test contracts; renders keycap badges (`1`, `2`, `3`, `4`, `↵`) visually with `aria-hidden="true"` inside buttons on `sm:` and above.
  - **Keyboard behavior (`!busy && !hasBlockingOverlay`):**
    - When inline Option 4 input is closed and `!isEditableTarget(e.target)`:
      - `Enter` or `"1"` → `e.preventDefault(); onResolve(approval.id, "approve")`
      - `"2"` (if `tier === 1`) → `e.preventDefault(); onResolve(approval.id, "approve_session")`
      - `"3"` → `e.preventDefault(); onResolve(approval.id, "deny")`
      - `"4"` → `e.preventDefault(); openInstructModeAndFocusInput()`
    - When inline Option 4 input is open:
      - Pressing `Enter` inside the input (with non-empty trimmed text) calls `onDenyAndInstruct(approval.id, text)` — resolving the approval as `"deny"` and letting `ChatWorkspace` send the follow-up instruction immediately once the turn unlocks (or queuing/awaiting turn completion before `POST /messages`).
      - Pressing `Escape` while the inline input is open closes ONLY the inline quick-input (registered at priority `400` in `useEscapeLayer`) without dismissing the permission card itself.
- **`QuestionCard` Enhancements:**
  - Add visual `1`..`9` badges on option buttons (`aria-hidden="true"`).
  - When `!busy && !hasBlockingOverlay && !isEditableTarget(e.target)`:
    - `"1"`..`"9"` → toggles corresponding `question.options[index]` (preventing out-of-range keys).
    - `Enter` → triggers `handleSubmit()` if `canSubmit`.
  - When focused in the `Custom answer` text input, pressing `Enter` submits if `canSubmit`.

### 5.3 Global Shortcuts (`src/web/ChatWorkspace.tsx`)

- `Cmd/Ctrl + B`: toggles the Left Sidebar (`setSidebarOpen((prev) => !prev)`) — works regardless of focus (and `preventDefault()` so browser bookmark bar isn't toggled accidentally when focused in chat).
- `Cmd/Ctrl + Shift + O`: opens `NewSessionModal` (`setNewSessionOpen(true)`).
- Shortcut hint tooltips (`title="Toggle sidebar (⌘B / Ctrl+B)"`, `title="New conversation (⌘⇧O / Ctrl+Shift+O)"`) on existing header `IconButton`s.

---

## 6. Deep Module 4: Virtualized Explorer Tree (`@tanstack/react-virtual`), Auto-Reveal & High-Contrast Editor

Based on reviewing the current Rails/monorepo Explorer + Read-Only Editor screenshot (`generate_onboarding_tasks.rb`), three structural usability bottlenecks need to be fixed behind one clean deep seam:
1. Opening/scrolling large trees recursively renders raw nested DOM trees without virtualization or active-file reveal.
2. Navigating to a file from a chat link, timeline row, or tab switch does **not** expand its ancestor folders or scroll/focus it in the Left Sidebar `Files` tree.
3. Both the file tree (no folder/file-type icons, dim `text-zinc-400` labels, no indent guides) and the read-only CodeMirror editor (washed-out `oneDark` slate foreground + missing Ruby/YAML/SQL/Shell modes) have low readability contrast.

### 6.1 Flattened Virtual Tree (`@tanstack/react-virtual` in `src/web/WorkspaceFilesSidebar.tsx`)

Adopt the same architectural insight VS Code and Antigravity use in `AbstractTree` / `ObjectTree`: separate hierarchical data/expansion state from DOM layout by projecting visible nodes into a **flat array**, and virtualize only the visible viewport slice.

- **New dependency:** `@tanstack/react-virtual` (only imported inside lazy-loaded `WorkspaceFilesSidebar.tsx`, adding `~4 kB` gzip to the lazy chunk and `0 B` to the initial main bundle).
- **Flat Row Projection (`FlatTreeRow`):**
  ```typescript
  type FlatTreeRow =
    | { id: string; kind: "section"; label: string }
    | { id: string; kind: "loading"; depth: number; label: string }
    | {
        id: string;
        kind: "directory";
        zone: ResourceZone;
        depth: number;
        name: string;
        path: string;
        expanded: boolean;
        repoName?: string;
      }
    | {
        id: string;
        kind: "file";
        zone: ResourceZone;
        depth: number;
        name: string;
        path: string;
        fileKey: string;
        isActive: boolean;
        repoName?: string;
      };
  ```
- **Virtualizer Configuration:**
  - `useVirtualizer({ count: flatRows.length, getScrollElement: () => scrollParentRef.current, estimateSize: () => 28, overscan: 12 })`
  - Renders **~25–35 DOM elements** regardless of whether 200 or 20,000 files are expanded across the repository or attached `context/` folders.
  - Maintains `aria-label="Workspace file tree"`, keyboard focus targets, and `role="tree"` / `role="treeitem"` semantics (`aria-expanded`, `aria-selected`, `aria-level`).

### 6.2 Auto-Expand Ancestors, Scroll Into View & Focus (`activeFileKey` Reveal)

Whenever `activeFileKey` changes (by clicking a `file://` chat link, Activity Timeline item, `ChangedFilesSummaryBar` item, or switching an open tab) **or** when the user clicks the new **Reveal active file** toolbar button:

1. **Ancestor Resolution (`parseActiveFileTarget`):**
   - For primary repo (`repos:<repoName>:<path>`): compute ancestor directories `["app", "app/services", "app/services/tasks"]`.
   - For attached context/document resources (`<zone>::<path>`): locate matching `attachedResources` root(s) and compute every intermediate directory key (`${zone}:${dir}`).
2. **Concurrent Ancestor Fetching (Abort-Safe):**
   - Add all ancestor directories into `expandedRepoDirs` / `expandedResourceKeys` immediately so the tree reflects expansion cleanly.
   - Fetch any missing intermediate directories in parallel via `fetchRepoTree` / `fetchResources` (guarded by an `AbortController` + request sequence token so rapid clicks between files never race).
3. **Virtual Scroll + Visual Focus Ring:**
   - Track a `pendingRevealKeyRef` (auto-armed whenever `activeFileKey` changes from external navigation).
   - Once `flatRows` contains `row.fileKey === pendingRevealKey`, call:
     `rowVirtualizer.scrollToIndex(index, { align: "center", behavior: "auto" })`
   - Scroll inside a `requestAnimationFrame` callback after virtualizer measurement updates, and apply a brief/clear active highlight border (`border-l-2 border-sky-400 bg-sky-500/18 text-white`) so the eye immediately locks onto the target file.
- **Toolbar Actions in `Files` Header:**
  - Keep existing **Refresh** (`RefreshCwIcon`) and mobile **Close** (`XIcon`).
  - Add compact `IconButton`s for **Reveal active file** (`Crosshair` / target icon, disabled when no `activeFileKey`) and **Collapse all folders**.

### 6.3 VS Code / Antigravity Explorer Visual Polish & `FileTypeIcon` (`src/web/FileTypeIcon.tsx`)

- **Folder Icons + SVG Chevrons:**
  - Replace raw ASCII chevrons (`▸`/`▾`) with crisp SVG `ChevronRightIcon` / `ChevronDownIcon` from `src/web/icons.tsx`.
  - Render `FolderIcon` (closed) and `FolderOpenIcon` (expanded) beside every directory name with subtle warm zinc/amber accent (`text-amber-300/80` when open, `text-zinc-400` when closed).
- **New `src/web/FileTypeIcon.tsx` Module:**
  - Maps filenames and extensions to crisp compact color-coded 14×14 SVG badges/icons (inspired by VS Code Material/Seti Dark+):
    - Ruby (`.rb`, `.rake`, `Gemfile`, `Rakefile`) → crimson `#fb7185` (`RB` / gem mark)
    - TypeScript (`.ts`, `.tsx`, `.mts`) → sky `#38bdf8`
    - JavaScript (`.js`, `.jsx`, `.mjs`, `.cjs`) → amber `#facc15`
    - JSON / YAML (`.json`, `.yml`, `.yaml`) → `#a78bfa` / `#fde047`
    - Markdown (`.md`, `.mdx`) → cyan `#67e8f9`
    - SQL (`.sql`) → emerald `#34d399`
    - Python (`.py`) → blue `#60a5fa`
    - Shell / Docker (`.sh`, `.zsh`, `Dockerfile`) → green `#4ade80` / cyan
    - CSS / HTML (`.css`, `.scss`, `.html`) → pink / orange
    - Generic fallback → high-contrast `FileTextIcon` (`text-zinc-400`).
- **Indent Guides & High-Contrast Contrast:**
  - Render clean `1px` vertical guide columns at each indentation step (`depth * 14px`, `bg-zinc-800/80`) matching VS Code Explorer.
  - Raise row contrast substantially:
    - Directory label: `text-zinc-100 font-medium` (hover `bg-zinc-800/75 text-white`).
    - File label: `text-zinc-200` (up from muted `text-zinc-400`), hover `bg-zinc-800/75 text-white`.
    - Active file row: `bg-sky-500/20 text-white font-medium border-l-2 border-sky-400`.
    - Truncated filenames include full path tooltip (`title={row.path}`).

### 6.4 High-Contrast Read-Only Editor Theme & Extended Language Support (`src/web/CodeMirrorViewer.tsx`)

- **Why Read-Only Looked Low Contrast:**
  1. `@codemirror/theme-one-dark` injects `#abb2bf` base foreground on muted slate `#282c34` styles that clashed with `baseTheme` (`EditorView.theme(...)` was also missing `{ dark: true }`).
  2. `loadLanguageExtension` only knew JS/TS, JSON, Markdown, Python, CSS, and HTML—falling back to **unhighlighted plain text (`[]`)** for Ruby (`.rb` in screenshot), YAML, SQL, Shell, Go, Rust, Dockerfile, etc.
- **High-Contrast VS Code Dark+ Theme (`src/web/CodeMirrorViewer.tsx`):**
  - Replace `@codemirror/theme-one-dark` with an explicit **Relay High-Contrast Dark+** `EditorView.theme({ ... }, { dark: true })` paired with `syntaxHighlighting(HighlightStyle.define([...]))` using `@codemirror/language` + `@lezer/highlight`:
    - Editor background `#0e1015`, gutter background `#12141b`, gutter border `#27272a`, gutter line numbers `#8e96a8`, active gutter `#f4f4f5`.
    - Default code foreground `#e6edf3` (~15:1 contrast ratio) and selection `rgba(56, 189, 248, 0.28)`.
    - Font size `13px`, `lineHeight: "1.6"`, cursor `#38bdf8`, highlighted target lines `rgba(56, 189, 248, 0.16)` with a left indicator.
    - Vivid syntax tokens: keywords `#ff7b72` / `#c792ea`, strings `#98c379` / `#a5d6ff`, functions & methods `#79c0ff`, classes/types/constants `#ffa657` / `#e5c07b`, comments `#8b949e` (italic), numbers `#f2cc60`, operators/punctuation `#7dd3fc`.
  - Keep read-only indicator subtle in the editor header (crisp `Read-only` pill in `WorkspaceEditorView.tsx`) without dimming code contrast at all.
- **Extended Language Highlighting (`@codemirror/legacy-modes` + language map):**
  - Install `@codemirror/legacy-modes` and lazy-load via `StreamLanguage.define(...)` inside `loadLanguageExtension(language)` so initial bundle stays unchanged:
    - `ruby` (`.rb`, `.rake`, `Gemfile`, `Rakefile`, `config.ru`)
    - `yaml` (`.yml`, `.yaml`)
    - `sql` (`.sql`)
    - `shell` (`.sh`, `.bash`, `.zsh`)
    - `go` (`.go`)
    - `rust` (`.rs`)
    - `dockerfile` (`Dockerfile`)
    - `toml` (`.toml`)
    - `diff` (`.diff`, `.patch`)
  - Align `detectLanguageFromPath` / extension mapping across `src/server/repoExplorer.ts` and `src/web/WorkspaceEditorView.tsx` so `.rb`, `.rake`, `.yml`, `.yaml`, `.sql`, `.sh`, `.go`, `.rs`, `Gemfile`, `Dockerfile`, and `.toml` map cleanly to their CodeMirror language key.

---

## 7. Phased GitHub Ticket Breakdown (`/to-tickets` Preview)

Each ticket builds sequentially and remains independently testable and committable:

1. **`[Phase 9.1]` Deep Module: Shared `MediaLightbox` (Zoom + Pointer Pan) & Compact Icon `MermaidBlock`**
   - Files: `src/web/icons.tsx`, `src/web/MediaLightbox.tsx`, `src/web/MermaidBlock.tsx`, `src/web/__tests__/MediaLightbox.test.tsx`, `src/web/__tests__/MarkdownContent.test.tsx`.
   - Scope: `MediaLightbox` (`cursor-grab`/`cursor-grabbing` pointer-capture drag-to-pan, wheel/double-click/button zoom `0.5x`–`4x`, floating zoom pill & icon actions), click-to-zoom Mermaid SVG container, compact mobile icon bar in `MermaidBlock` preserving `aria-label` contracts, lazy bundle split.

2. **`[Phase 9.2]` Deep Module: `useEscapeLayer` Stack & WAC Keyboard UX (`PermissionCard`, `QuestionCard`, Global Shortcuts)**
   - Files: `src/web/keyboardLayers.ts`, `src/web/InteractiveCards.tsx`, `src/web/DrawerSheet.tsx`, `src/web/ArtifactsDrawer.tsx`, `src/web/WorkspaceScopePopover.tsx`, `src/web/NewSessionModal.tsx`, `src/web/MediaLightbox.tsx`, `src/web/ChatWorkspace.tsx`, `src/web/__tests__/KeyboardLayers.test.tsx`, `src/web/__tests__/InteractiveCards.test.tsx`.
   - Scope: LIFO `useEscapeLayer` priority stack across all overlays, `PermissionCard` hotkeys (`Enter`/`1`/`2`/`3`/`4`) + inline Option 4 "Deny & instruct" quick-reply workflow, `QuestionCard` (`1`–`9` + `Enter`), `MediaLightbox` (`+`/`-`/`0`), and `Cmd/Ctrl+B` + `Cmd/Ctrl+Shift+O`.

3. **`[Phase 9.3]` Backend: `SessionAttachmentStore` (Adaptive Optimization + 4 MB Cap), SQLite `v9` `message_attachments`, Upload/Serve Routes & Per-Session Sandbox Mount**
   - Files: `package.json`, `src/shared/chat.ts`, `src/server/config.ts`, `src/server/sessionAttachments.ts`, `src/server/db.ts`, `src/server/app.ts`, `src/server/sandboxLauncher.ts`, `src/server/__tests__/session-attachments.test.ts`, `src/server/__tests__/session-store.test.ts`, `src/server/__tests__/sandbox-launcher.test.ts`.
   - Scope: Host binary validation (magic bytes PNG/JPEG/WebP, 15 MB raw ceiling, server-side `sharp` adaptive WebP optimization ladder, strict 4 MB final cap with `413` on overflow, max 4/msg), SQLite `v9` table + `getSession()` hydration, `POST`/`GET`/`DELETE /api/sessions/:id/attachments`, session-delete cleanup, and per-session `:ro` `/workspace/session_attachments` Docker mount.

4. **`[Phase 9.4]` Backend: Multimodal ACP `session/prompt` Image Blocks, Capability Negotiation & Sandbox Fallback**
   - Files: `src/shared/chat.ts`, `src/server/acpRuntime.ts`, `src/server/app.ts`, `scripts/fake-acp-agent.mjs`, `src/server/__tests__/acp-runtime.test.ts`.
   - Scope: `RunTurnInput.images`, `agentCapabilities.promptCapabilities.image` inspection in `LiveAcpConnection.executeTurn`, multimodal `[text, ...image]` ACP prompt encoding, read-only container-path prompt fallback when `promptCapabilities.image !== true`, `supportsImagePrompt` in capabilities response, and `fake-acp-agent.mjs` multimodal echo tests.

5. **`[Phase 9.5]` Frontend: `imageOptimizer` + Chat Composer Image Upload (Paste / Drag-Drop / Picker), History Thumbnails & Lightbox Integration**
   - Files: `src/web/imageOptimizer.ts`, `src/web/chatClient.ts`, `src/web/MessageTurnItem.tsx`, `src/web/ChatWorkspace.tsx`, `src/web/__tests__/imageOptimizer.test.ts`, `src/web/__tests__/ChatImageAttachments.test.tsx`, `src/web/__tests__/PolishRegression.test.tsx`.
   - Scope: Client Canvas → WebP adaptive optimizer (`<= 512 KiB` passthrough, `2560px` / `q=0.90` ladder targeting `<= 4 MB`), Paste/Drop/Picker upload workflow, 4-image / 4 MB stored (15 MB raw) client guards, draft thumbnail preview/savings badge/delete/lightbox, capability fallback notice, image-only or image+text send support, and clickable historical user message thumbnails opening `MediaLightbox` across reloaded sessions.

6. **`[Phase 9.6]` Deep Module: Virtualized Explorer Tree (`@tanstack/react-virtual` + Auto-Reveal + VS Code Icons) & High-Contrast CodeMirror Theme + Extended Languages**
   - Files: `package.json`, `src/web/icons.tsx`, `src/web/FileTypeIcon.tsx`, `src/web/WorkspaceFilesSidebar.tsx`, `src/web/CodeMirrorViewer.tsx`, `src/web/WorkspaceEditorView.tsx`, `src/server/repoExplorer.ts`, `src/web/__tests__/WorkspaceFilesSidebar.test.tsx`, `src/web/__tests__/WorkspaceEditorView.test.tsx`.
   - Scope: Flattened `@tanstack/react-virtual` file tree supporting both primary repos and attached resources, automatic ancestor folder expansion + scroll-to-focus on file navigation, VS Code folder/file-type icons + vertical indent guides + high-contrast active/row styling, Dark+ high-contrast CodeMirror theme replacing muted slate, and lazy `@codemirror/legacy-modes` highlighting (Ruby, YAML, SQL, Shell, Go, Rust, Dockerfile, TOML).

---

## 8. Verification & Non-Regression Plan

- **Bundle Budget Check:** `pnpm build` main Vite entry chunk (`dist/web/assets/index-*.js`) MUST remain `< 120 kB` by lazy-loading `MediaLightbox`.
- **Full Verification Gate per Ticket:**
  ```bash
  source ~/.nvm/nvm.sh && nvm use 20 && pnpm typecheck && pnpm lint && pnpm test && pnpm build
  ```
- **Contract Preservation:**
  - Preserve existing accessible button/region labels tested across `App.test.tsx`, `InteractiveCards.test.tsx`, `MarkdownContent.test.tsx`, and `PolishRegression.test.tsx`.
  - Preserve single-repo sandbox isolation (`sandboxLauncher` mounts ONLY the active session's attachment directory `:ro`, never sharing across sessions).
  - Never send ACP `{ type: "image" }` blocks to agents unless `agentCapabilities.promptCapabilities?.image === true`.
