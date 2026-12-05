# 35. Message queue while the agent works

## Goal
Let the user keep typing (text and images) while a turn runs. The message waits in a queue,
shows in the conversation as clearly "Queued", can be edited back into the composer or deleted,
and starts by itself when the running turn finishes.

## Design
- **Server-side queue** (`queued_messages` table), so it survives reloads, other devices and
  relay restarts. Images stay unbound pending attachments until the message starts; they are
  excluded from `pendingAttachments` so they don't reappear in the composer.
- `POST /api/sessions/:id/queue` queues (max 20). If no turn is running it starts at once, so a
  message is never stranded by a race.
- `DELETE /api/sessions/:id/queue/:queuedId` removes and returns the item. Without `?discard=1`
  its images stay pending so the client can put text and images back in the composer ("Edit").
- `POST /api/sessions/:id/queue/:queuedId/send` ("Send now") starts a held item when idle.
- The `queue_updated` SSE event carries the whole queue after any change; `GET /api/sessions/:id`
  returns `queuedMessages`. The events table CHECK is migrated to allow the new type.
- **Drain rule:** only a turn that *completed* starts the next item. A cancelled or failed turn
  holds the queue (the UI shows "paused" with Send now / Edit / Delete), so one failure or a Stop
  can't run everything waiting. A restart-interrupted turn resumes after the deploy and then drains.
- **UI:** the composer stays enabled while running; the button reads "Queue". Queued items sit at
  the bottom of the conversation with a dashed amber outline, a "Queued #n" badge and a header
  line explaining when they start.

## Out of scope
Reordering queued items; queueing for auto (task) sessions.
