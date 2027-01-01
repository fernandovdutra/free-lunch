# AI Bridge (two-way Drive file exchange)

Path two of the Free Lunch AI bridge: instead of an MCP connection, Free
Lunch and an external AI exchange files in a Google Drive folder.

- **Snapshot** (Free Lunch → AI): `exportBridgeSnapshot` runs daily at
  06:30 Europe/Amsterdam and updates the pre-created `snapshot-latest.json`
  file in place — a versioned JSON document with the full category list,
  the last 90 days of transactions (including `id`, `tags`, `note`, and an
  `updatedAt` optimistic-lock token per transaction), plus budgets, goals,
  advisor memory and bank-connection status as context. Because the
  functions service account has no personal Google Drive storage quota,
  `snapshot-latest.json` must be pre-created once by the folder owner;
  the job PATCHes its content in place, carries the generation day in the
  snapshot's `date` field, and does no retention pruning.
- **Corrections** (AI → Free Lunch): the AI drops `corrections-YYYY-MM-DD.json`
  files (schema: `functions/src/bridge/schema.ts`). `importBridgeCorrections`
  polls every 30 minutes, validates each item against live data, and writes
  it into the `bridgeCorrections` review queue. **Importing never applies a
  change — unless the file carries Fernando's chat approval (next bullet).**
  Each queued item is approved or rejected individually
  (`approveBridgeCorrection` / `rejectBridgeCorrection` callables, rendered
  by the "Bridge review" card on the Settings → Categorization screen);
  applying goes through the same write logic as the MCP write tools, writes
  a `bridgeOperations` audit record, and can be undone
  (`undoBridgeCorrection`) within 90 days while the transaction is
  untouched since. Items whose transaction changed since the snapshot are
  parked as `stale`, never forced.
- **Chat approval (auto-apply on import)**: reviews normally happen in chat
  with the AI, not in the app. A corrections file Fernando approved there
  carries a top-level marker:

  ```json
  "approval": {
    "approvedBy": "Fernando",
    "approvedVia": "chat",
    "approvedAt": "2027-01-01T12:00:00.000Z"
  }
  ```

  For a file with a valid marker, the importer applies each valid item on
  import through the exact path an in-app approval uses (same write logic,
  same `bridgeOperations` audit record, same 90-day undo), and the queue
  item lands directly in the terminal `applied` status with the approval
  provenance (`approvedBy` / `approvedVia` / `approvedAt` plus the source
  file) recorded on it, so the app's history shows the item was
  auto-applied from a chat approval. Everything else is unchanged:
  validation still rejects bad items, the stale lock still parks items
  whose transaction changed since the snapshot (auto-apply never forces),
  and an item whose apply fails is left `failed` with the error recorded,
  without wedging the rest of the file. A **malformed** approval block
  never triggers auto-apply: the file is imported as unapproved (items
  queue as usual) and the problem is reported in the import summary and
  log. Files without the block behave exactly as before.
  **Trust model:** the marker is a plain JSON field, so it is only as
  trustworthy as write access to the bridge Drive folder — which is held
  solely by Fernando and the project's two service accounts. Anyone who
  can write to that folder could already drop arbitrary unapproved
  corrections; the marker additionally lets them mark Fernando's approval,
  which is why the folder must never be shared more widely.
- A correction can change the category, the split allocation, tags and the
  note, and — since the reimbursement extension — the reimbursement
  marking: `setReimbursement` writes a complete marking in the app's own
  `ReimbursementInfo` shape (`type: 'work' | 'personal'` — the data model
  has no other type — `status: 'pending' | 'cleared'`, optional `amount`,
  `linkedTransactionId`, `note`; the server stamps `clearedAt`), and
  `clearReimbursement: true` removes a marking. Both are validated at
  import (no markings on split or non-expense/income transactions, no
  overwriting or clearing bundled reimbursement allocations, no splits on
  reimbursed transactions, no `setCategoryId` on split or transfer
  transactions, cent-exact amounts at or below the transaction amount, and
  linked transactions must exist) and are covered by the same audit/undo
  machinery as every other field.

## On-demand snapshots

The daily 06:30 export is not the only way to get a snapshot. Create a new
file named `request-snapshot.json` in the bridge folder (its content is
ignored; `{}` is fine) and `snapshot-latest.json` is refreshed within about
a minute. A dedicated lightweight poller (`pollBridgeSnapshotRequests`,
every minute) spots unprocessed request files, runs the same export as the
daily schedule under an in-flight lease lock, and marks each request
processed (Drive `appProperties` stamp + per-file Firestore record under
`bridgeState/main/processedFiles/{fileId}`), so each request fires
**exactly once** and duplicate request files never cause a second
snapshot. If the export fails, the request is left unprocessed and the
next poll retries it. **Important:** overwriting an already-processed
`request-snapshot.json` in place preserves its Drive file ID and
`bridgeProcessed` stamp and will **not** re-trigger a snapshot — create a
new `request-snapshot.json` file (or delete the old one and create a fresh
file) whenever you want another on-demand export. This is the path for an
AI with Drive access: drop a fresh request file at any time instead of
waiting for the next 06:30 run.

## Switching it on

1. Create a Drive folder (e.g. `Free Lunch Bridge/`) and share it with the
   Cloud Functions service account email (the project's default compute /
   App Engine service account) as Editor. Pre-create an empty
   `snapshot-latest.json` file in that folder (service accounts cannot
   create new files in a personal Drive folder because they have no
   storage quota of their own). The functions authenticate via Application
   Default Credentials — no key file is stored anywhere.
2. The folder's ID is baked into `functions/src/bridge/config.ts` as
   `DEFAULT_DRIVE_FOLDER_ID` (the deploy workflow cannot be edited by the
   GitHub App that ships this code, so no env wiring happens there).
   `BRIDGE_DRIVE_FOLDER_ID` still overrides it when set. To disable
   the bridge, remove the service account's access to the folder.
3. Deploy the functions. The next 06:30 run updates `snapshot-latest.json`;
   the importer picks up any `corrections-*.json` file within 30 minutes.
   To get a snapshot sooner, drop a new `request-snapshot.json` file into
   the folder (see "On-demand snapshots" above).

`SINGLE_USER_ID` must also be set (it already is, for the MCP server and
insight jobs): the bridge is single-user by the same boundary.
