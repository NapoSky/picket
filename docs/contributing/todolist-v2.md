# Todolist V2 rollout and legacy retirement

## Deployment

Every new todolist uses Components V2, with or without images. The existing `/todolist create` form always
includes the two optional uploads. No environment variable or activation step is required. The slash command
name and options do not change; command redeployment is not required for this form change.

Deploy normally. During a rolling rotation, an older replica can briefly reject a click on a V2 list created by
a newer replica; this transition risk is accepted. Once the rotation finishes, every replica reads both formats.
Already-open legacy forms are also accepted and create V2 lists on the new version.

Once any V2 list exists, a rollback must retain V2 readers. Rolling back to a binary from before this change
would leave those V2 lists unusable. There is no switch to resume legacy list creation.

No database migration or stored list content is introduced. Images are downloaded from the resolved Discord CDN
uploads, validated, and attached to the final Discord messages. Task updates keep attachment IDs; they do not
download or reupload image bytes. Audit records keep creation metadata only.
Discord exposes gallery uploads through `media.attachment_id`, often with an empty message `attachments` array.
The V2 reader recovers those IDs and filenames and retains them on edits; this is V2 lifecycle code to keep after V1 retirement.

## Message lifecycle

There are at most 25 task buttons per message. A list of 70 short tasks remains 25 / 25 / 20. The top image belongs
only to the first message and the bottom image only to the last, inside the content and above the controls.
Images are never moved when a page completes.

The text budget reserves space for the title, localized page marker and growth from crossing out completed tasks.
Extremely long free text can produce a continuation without buttons. It belongs to a task page; its message ID
is carried by that page's surviving button IDs. During publication, the owner's buttons stay disabled until all
continuations exist and their IDs are installed. Completion deletes the continuations before the owner so a
temporary deletion failure leaves a retryable task button. A continuation already deleted manually is tolerated.

These links are V2 lifecycle state stored in Discord, not legacy compatibility. Keep them after legacy retirement.

## Planned legacy retirement

The proposed user-facing deadline is **1 January 2027**. Announce and confirm the deadline before removing legacy
support. This branch does not silently expire messages on a timer: retirement is an explicit subsequent change.
Old messages can remain visible; the retirement change must answer old buttons with a localized instruction to
recreate the list, without deleting their history.

The temporary code is marked `TEMPORARY V1`:

- `packages/todolist/src/application/legacy-page.ts`: reading and updating already-published legacy embeds.
- The legacy fallback and import in `tick-todolist-item.ts`.
- The legacy modal payload accepted alongside `create_v2`, once any open old forms have expired.

**Do not remove** the `td:1` interaction protocol: the number is independent of Discord Components V2 and remains
in use by new lists. Keep item parsing, quantities, duplicate merging, categories, per-message PostgreSQL locks,
attachment retention, continuation cleanup, feature/access checks and the shared legacy transport used by timers
and other bot features.
The domain layout is also shared by V2; its historical default budgets do not make it V1-only code.

Historical embed creation exists only in `packages/todolist/tests/legacy-fixture.ts`, to reproduce messages
published before migration. Production creation always uses V2.

## Inventory of compatibility tests

All executable compatibility cases include `TEMPORARY V1` in their test or describe name. Generic V2 tests use
`td:1:create_v2`; accepting the old `create` modal payload is tested separately, rather than required by the
normal V2 workflow.

| File | Compatibility-specific cases | Retirement action |
| --- | --- | --- |
| `packages/todolist/tests/application.test.ts` | The describe block `TickTodolistItem legacy compatibility (TEMPORARY V1)` | Replace old lifecycle expectations with explicit retirement coverage; keep the V2 creation tests above it. |
| `packages/todolist/tests/components.test.ts` | The single `TEMPORARY V1` historical text-budget case | Replace that case; keep every V2 lifecycle, image, pagination and cleanup test. |
| `packages/todolist/tests/commands.test.ts` | The single `TEMPORARY V1` old open-form case | Remove old modal acceptance only; keep V2 command/permission/quantity tests. |
| `apps/bot/tests/skeleton.int.test.ts` | The single `TEMPORARY V1` old open-form case | Replace the old form expectation; keep the shared signed ingress, settings and V2 integration cases. |
| `apps/bot/tests/todolist-v2.int.test.ts` | The `TEMPORARY V1` old 25-button budget, old 70-task lifecycle and combined 70-task quantity/category row | Expect the retirement reply without mutating these messages; keep the independent V2 cases, including the V2 row of the combined test. |
| `packages/todolist/tests/legacy-fixture.ts` | Historical embed construction only | Keep the fixture as needed to verify that retired messages are explicitly rejected without modification. |

Find every tagged boundary with `rg -n 'TEMPORARY V1' packages/todolist apps/bot/tests`. The retirement reply and
the announced deadline are a separate future change; the current branch deliberately keeps compatibility active.

## Validation to retain at retirement

Keep `components.test.ts`, the V2 section of `commands.test.ts`, `image-downloads.test.ts`, upload mapper tests,
and `apps/bot/tests/todolist-v2.int.test.ts`. Replace legacy-specific expectations with the retirement reply;
do not discard the shared command/guard or skeleton integration tests.

Verify full completion of 25 buttons, three pages of 70 tasks completed in a different order, simultaneous clicks
from distinct replicas, quantities, stale buttons, image retention on JSON edits, failed publication cleanup,
4,000-character inputs with continuations and their cleanup after restart. Also check the finalized payload and
image rendering on Discord desktop/mobile before deployment; HTTP simulations do not prove Discord's rendering.
