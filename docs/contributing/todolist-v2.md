# Todolist V2 lifecycle and V1 retirement

## January deployment

**Do not merge or deploy this retirement before 1 January 2027.** The deadline was communicated in the
[official announcement](https://discord.com/channels/1557268355386187827/1557271242040680519/1582208389809836123)
and the [original feature request](https://discord.com/channels/1557268355386187827/1581813300600115300/1582207791752290515).
Users were asked to finish or recreate old lists by 31 December 2026.

Retirement happens when this version is deployed; there is no clock-based expiry, environment switch or database
migration. Production keeps its existing compatibility until that deployment. During a rolling update an old
replica can still process a legacy click, so wait for the full rotation before verifying the retirement reply.

Every new list uses Components V2, with or without images. The `/todolist create` form keeps its two optional
uploads, name and options; slash-command registration does not change. V2 forms already open before the update
remain valid. The old text-only `td:1:create` form is expired without publishing a message.

Once any V2 list exists, a rollback must retain V2 readers and gallery attachment retention. A binary from before
the V2 rollout would leave current lists unusable. There is no switch to resume legacy list creation.

## Retired messages

`TickTodolistItem` still recognizes an old embed and returns `retired`. Presentation sends a private, localized
instruction to recreate the list with `/todolist create`. The original tasks, counters, buttons and messages stay
unchanged: there is no automatic conversion, editing or deletion of old pages.

The former `legacy-page.ts` reader/editor and old modal payload constant are removed. A format guard remains
only to explain retirement to members clicking historical buttons. Unreadable V2 content keeps its separate
error reply.

**Keep the `td:1` interaction protocol.** Its number is independent of the Discord message format. Existing V2
buttons, open forms and continuation links all depend on the same IDs. Keep the shared parser, quantities,
duplicate merging, categories, layout, per-message PostgreSQL locks, feature/access guards and generic embed
transport used by timers and other bot features.

## V2 images and message lifecycle

There are at most 25 task buttons per message; 70 short tasks remain 25 / 25 / 20. The top image belongs only to
the first message and the bottom image only to the last, inside the content and above the controls. Images are
never moved when a page completes.

Images are downloaded from resolved Discord CDN uploads, validated and attached to final messages. Discord often
exposes consumed gallery uploads only through `media.attachment_id`, with an empty message `attachments` array.
The V2 reader recovers their IDs and filenames and retains them on every edit without downloading or reuploading
the image bytes. This is permanent V2 lifecycle code, including after legacy retirement.

The text budget reserves room for the title, localized page marker and completed-task formatting. Extremely long
notes can produce continuations without buttons. Their message IDs live in the owner's surviving button IDs.
During publication, owner buttons stay disabled until continuation links exist. Completion deletes continuations
before the owner; a failed deletion leaves a retryable task button, and a manually deleted continuation is tolerated.
These links survive restarts and remain V2 state. No task text or image content is added to the database; audit
records keep creation metadata only.

## Regression coverage

- `application.test.ts`: shared lock, race, stale-button, quantity, error and completion cases use V2. Historical
  lists of 1, 25 and 70 tasks receive `retired` with fetch-only access and no mutation.
- `components.test.ts`: retain all V2 image, pagination and continuation coverage. The historical long-text
  fixture is preserved unchanged when its buttons are clicked.
- `commands.test.ts`: old forms expire without sends or downloads; old buttons return the dedicated retirement
  message in all seven locales. Keep V2 upload, permission and feature/access checks.
- `skeleton.int.test.ts`: keep signed ingress, settings and V2 integration. A signed old form expires without
  publishing a message.
- `todolist-v2.int.test.ts`: old 25-button, 70-task and quantity/category embeds remain unchanged, including
  alongside a working V2 list. Keep the V2 25/70 completion, images, quantity/category, concurrency, 4,000-character,
  continuation, rollback and audit cases.
- `legacy-fixture.ts`: retain historical construction only for rejection tests; production cannot create V1 lists.
- Keep Discord upload mapping, image download and gallery retention tests, including `read-panel.test.ts`.

Before merging in January, confirm that the announcement is still visible, run CI, and inspect this branch's diff
for changes outside the retirement boundaries. After deployment, verify a preserved old list receives the private
retirement reply without changing, and a current illustrated list still updates and completes correctly.
