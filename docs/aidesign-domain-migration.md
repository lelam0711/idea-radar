# Companion v0.11.34 — aidesignmmo.com

## Deployment and safety

- The worker entry point is https://aidesignmmo.com/design-2d.
- Reload the existing unpacked extension after copying this release, approve
  the new domain permissions in Chrome, and refresh Idea Radar.
- Pairing, candidates, Etsy library, saved sessions and old PNG URLs remain
  unchanged. The pre-migration backup is kept outside this release.
- Untagged legacy jobs are never claimed by the new platform worker.
- Credentials stay inside the new site's authenticated client. Companion does
  not migrate cookies, passwords, tokens or credit from the old domain.

## Compatibility verified from the live site

| Idea Radar | New site | Status |
| --- | --- | --- |
| Redesign Auto | Redesign Auto | One input per local job; no percentage control exposed upstream |
| Redesign / Template Series | Redesign | Change instruction required; up to 2,000 characters |
| Cloner | Clone Design | One image per local job |
| HD / Full HD / Redesign Style | No matching enabled mode | Blocked, no silent downgrade |
| Scheduled Bulk | No verified new-domain scheduling contract | Blocked |

Queue batches use sequential jobs or up to five owned background worker tabs.
Each standard job currently costs one design. A changed upstream price stops
submission instead of silently accepting a higher charge. Mockup add-ons are
never enabled automatically.

## Tracking

The primary source is the site's authenticated job server function, keyed by
the exact remote job ID. Its public function identity is verified before use;
an incompatible deployment fails closed. Polling does not reload the page.

Each submission has a receipt written before creation, both in extension
storage and the site's local storage. Successful responses are retained before
local synchronization. Reload or a lost local response resumes the same remote
job, not a new charged generation. An ambiguous upstream response without a
recoverable receipt/job ID remains paused for inspection; it is never guessed
from timestamp alone.

The new `design_assets` table has **no job_id column**. Exact returned asset IDs
are persisted for direct library/analytics reconciliation. This is deliberately
not a claim that timestamp-only matching is safe. DOM remains form verification,
not the primary output tracker.

## Test record

- Live native UI probe: one Redesign Auto image completed; charged one credit.
- Unit/API regression suite: 305 JavaScript tests and 46 collector tests passed.
- Full installed-Companion integration probe still requires Reload/permission
  approval on the user's Chrome profile. Do not claim this final probe passed
  until its local job/output and recovery have actually been observed.

Existing broader workspace audit items remain a separate follow-up; this
domain migration does not claim to have completed every previously proposed
storage, library and UI improvement.

## v0.11.30 diagnostic follow-up

- Installed v0.11.29 connected and completed a form-only probe correctly.
- The subsequent API probe reached SUBMITTED without a remote ID. It was
  cancelled locally before further tests; no automatic generation retries.
- The original exception was hidden by v0.11.29's ambiguous-submission state.
  v0.11.30 retains that exception in the job and heartbeat, shows it in the UI,
  and distinguishes confirmed pre-submit failure from an uncertain response.
- An existing in-flight receipt is never reclassified as safe to resubmit.
- An idle worker on the site's home/resources route opens Design 2D before
  filling a new job; an existing remote job continues tracking without that
  navigation.
- 306 JavaScript regression tests passed. The cause of the reported upstream
  creation failure and the final installed integration probe remain unverified.

## v0.11.31 — confirmed missing batch initialization

The installed v0.11.30 diagnostic probe exposed `Không thể kiểm tra quyền chức
năng` at submission. A native UI control succeeded and revealed the missing
step: the UI calls start-batch with `{modeId, count:1}`, receives a **server batch
ID**, and only then submits the image. Earlier Companion code incorrectly used
its own receipt UUID as batch_id. v0.11.31 initializes the batch through the same
observed public server function and persists the returned ID before generation.

The successful native control's exact remote job ID was explicitly attached to
the isolated test job (not inferred from timestamps). Companion resumed tracking
after a worker refresh and captured one PNG into Output Review. This validates
the tracker, **not yet the corrected automated submission**.

The analytics queue now distinguishes executionPlatform from analytics platform
and includes exact remoteAssetId values. A newly owned worker can adopt orphaned
SUBMITTED/REMOTE_RUNNING tracking after extension Reload without creating an
image again. The manual Open Bodong button can initialize a missing owned worker.

Release requires a fresh extension Reload before the corrected end-to-end submit
and analytics flow can be verified. No legacy batch has been reactivated.

## v0.11.32 — split module and zero-based position

The first installed v0.11.31 automatic submit stopped before generation because
start-batch is **not exported by index**. The observed Design2D module imports it
as `r` from `use-tier-BDslHa0i.js`; that module defines the verified start-batch
function as `O` and exports `O as r`. The adapter now follows the corresponding
same-origin `use-tier-*` import, caches that public module, and verifies the
function identity inside it before calling. It also uses `batch_index:0` for its
single image, matching the native UI's zero-based positions.

The regression fixture now mirrors the real two-module layout instead of placing
every function into a fake single bundle. All 307 JavaScript tests pass. The
existing native control's PNG and Amazon metadata both reached Idea Radar (UI:
1/1 output has metadata). Automated creation with v0.11.32 remains pending the
installed-extension Reload and live probe; the safe pre-generation rejection
from v0.11.31 used no additional credit.

## v0.11.32 — installed integration verification (2026-11-21)

All three automated probes completed with exactly one SUBMITTED event and one
PNG each. Automatic generation retries were disabled during these tests.

| Mode | Local job | Result |
| --- | --- | --- |
| Redesign Auto | `5e0a40a2-c541-4f85-9d5c-fdd1b90e5c7d` | PNG + Amazon Analytics READY |
| Redesign | `551fccf4-eaa4-4453-97d1-84603710d4eb` | PNG + Amazon Analytics READY |
| Cloner | `d60049bd-3246-4082-8cfd-3bf496a73127` | PNG, Analytics intentionally off |

The Auto worker was refreshed after submission and resumed the same remote ID.
The local server was restarted while Redesign was running; tracking recovered
the same remote ID without another submission. Orphan adoption after extension
Reload is regression-tested, but was not separately exercised live in-flight.
Five-way concurrency on the new domain has not yet been live-tested.

The final regression run passed 309 JavaScript tests and 46 collector tests.
The Etsy library hash is identical to the pre-migration backup. Existing user
queues were not submitted; probes are confined to the isolated test session.
The three automated images add three successful one-credit generations, within
the authorized 20-credit probe limit. Earlier native controls are separate.

Backend guards now keep standalone new-domain jobs visible to worker recovery,
ignore late running events after completion, and terminate explicit remote
completion without a valid output rather than tracking it forever. No extension
Reload is needed beyond the already installed v0.11.32 for these backend guards.

## v0.11.33 — first parallel probe and background form fix

An authorized six-row parallel probe on v0.11.32, batch
`2ba3085c-5ad4-4d58-b78f-1a36ea37a286`, exposed a cold-background-tab race.
Rows 2 and 4 failed before submission because React had not mounted the mode
selector. Rows 1, 3, 5 and 6 each submitted once and completed with one PNG.
This run did **not** establish five concurrent remote jobs. It spent four
one-credit generations; the two pre-submit failures were not generated again.

Automatic API jobs no longer fill or depend on a mounted DOM form. They still
validate the live API mode/schema/price, persist a receipt before creation and
track exact remote job/asset IDs. Form-only/manual previews retain DOM filling
and wait for rendering rather than fail immediately when a field is absent.
A worker-runtime regression test exercises automatic create with a document
whose form access throws, verifying one API create and a saved remote ID.
All 310 JavaScript tests passed. Installed v0.11.33 requires Reload before a
new six-row five-worker probe can verify the fix on the user's Chrome profile.
No five-way success claim should be made from the first partial probe alone.

## v0.11.33 — five-worker live verification passed (2026-11-21)

After the installed extension Reload, batch
`41f928dd-fbd7-431e-9226-408b38f552eb` ran six Redesign Auto rows with Amazon
Analytics enabled, concurrency five, generation retries off and automatic
interruption recovery off. The same public input image was used six times;
distinct job/asset IDs, not image similarity or timestamps, determined mapping.
No worker tab was activated or clicked during generation.

- Five distinct workers submitted rows 1–5 between 08:18:19 and 08:18:21
  Asia/Saigon; all five received distinct remote job IDs and overlapped in
  REMOTE_RUNNING. Row 6 remained QUEUED during this interval.
- The first output completed at 08:19:53.134. The sixth row was automatically
  claimed at 08:20:00.706 (about 7.6 seconds later), reused a free worker,
  received its own remote job ID, and completed at 08:21:10.821.
- Final result: COMPLETED, 6/6 PNG, zero failed/skipped rows, exactly one
  SUBMITTED event per row, six unique remote jobs, six unique output URLs and
  six unique asset IDs. All six outputs map to their exact original row IDs.
- All six Analytics records reached READY. The live Output Review updated
  without another page refresh, displaying six outputs and 6/6 metadata.
- This rerun used six one-credit generations. Together with the earlier
  recorded migration/control probes and the four-image partial parallel run,
  the recorded total remains within the user's 20-credit authorization.
- The Etsy library hash still matches the pre-migration backup. User queues
  outside the isolated Companion domain probe session were not submitted.

No additional extension update is necessary for this verified path. This test
establishes five in-flight Auto jobs and automatic slot refill; it does not
claim a 100-image stress test, unavailable Style/HD/scheduling support, or a
live five-way test of every other mode.

## 2026-11-24 Auto audit and v0.11.34

The site's current public bundle is `index-Dmsk-G0r.js`, with start-batch in
`use-tier-DhMsfV6B.js`. Existing function hashes still resolve across renamed
exports. The live schema still enables Clone Design, Redesign and Redesign
Auto for one credit/image. Auto has no similarity/percentage field.

The user's cancelled batch `f167984f-0a56-41ee-b880-1afd02e829df` had actually
submitted its first remote job `63b8a7e7-c8c9-4858-b78b-ac7967a12c7b` before
local cancellation after about 36 seconds. Read-only reconciliation returned
remote `state:error`. This was not evidence that submission never occurred.
No cancelled user batch was reactivated.

An isolated audit run, `4ac6cedf-4636-4df2-902a-95a935e96389`, submitted at most
11 jobs with automatic generation/recovery retries off:

- `c590a5e3-9022-4ec4-9d98-0f5519c11106`: Auto on the exact user queue image;
  completed with PNG and Amazon Analytics READY.
- Control batch `1aec9b04-b422-414a-aaf6-2a4c3fabe2de`: known Amazon URL and
  existing Bodong-hosted PNG; both completed, Analytics intentionally off.
- `a95d5948-a6e6-4b56-a87f-871e0c596c9c` (Cloner) and
  `dffc1661-a986-435c-87c3-e674258bd0e8` (Redesign with change instruction):
  both completed with PNG and Amazon Analytics READY.
- UI batch `7dba8427-f9f3-46a0-85cb-a96789537217`: selected two candidates,
  created three independent Auto copies each through the new UI, selected five
  workers and submitted using the actual Send button/confirmation. All six
  received distinct remote IDs; four completed with PNG/Analytics READY.
  Rows 2 and 6 returned `state:done`, `success:false`, error
  `Tạo Design Lỗi, Vui lòng thử lại`, and **charged:0**, verified by exact IDs
  `b61471fd-a8f6-4ac9-9f39-beb78d8fb40a` and
  `6b2d973f-1f19-454c-8400-f7bc4b6d6153`. These are upstream generation
  failures, not missed valid outputs. The other rows continued.

Final audit: nine PNG, two confirmed no-charge failures, no duplicate create.
The observed successful generations cost one credit each, within the fresh
20-credit authorization. The original user's 22-row queue and Etsy library
hash remain unchanged. Backup: `backups/autoflow-audit-20261124` in local data.

v0.11.34 changes:

- Replace dead Min/Max percentage UI with 1–100 independent Auto copies per
  candidate; cap each add operation at 100 jobs and keep unique copy row IDs.
- Offer explicit conversion of old percentage queues, retaining inputs, row
  identity/count and existing history. Never silently discard an old request.
- Display an owned-worker status panel explaining API submission and output
  tracking. Native Bodong result cards/form need not change during API jobs.
- Increase cold-worker connection readiness grace to about 32 seconds.
- Bound mode/poll reads at 20 seconds while retaining remote IDs. Billable
  creation is not blindly timed out/retried.
- Treat done-with-only-failed-results as terminal failure; expose the real item
  error, mark its checkpoint failed, and clear a proven failed legacy receipt
  on explicit recovery instead of polling the old failed job forever.
- Retain failed remote submissions in the sent count; distinguish an exhausted
  parallel queue from a mid-chain interruption. Independent copies of the same
  candidate are not falsely labelled retries.

Live generation above used installed Companion/server v0.11.33 with the revised
frontend served from source. Updated v0.11.34 source, Desktop extension and ZIP
are prepared. Automatic server control invocation was blocked, so the user was
asked to run Restart, Reload Companion and refresh. Do not claim the deployed
v0.11.34 worker panel/recovery has passed its final installed probe until that
handshake and verification actually occur.

Final regression run: 315 JavaScript tests and 46 collector tests passed.

## Installed v0.11.34 retry verification passed (2026-11-24)

After the user's Restart/Reload, an owned worker reported v0.11.34 IDLE with
no API error. The visible worker status panel was confirmed during execution.
The first recovery call exposed a remaining backend eligibility gap: the
old text matcher did not recognize the new done-with-no-output failure message.
No generation occurred from those rejected recovery calls.

The backend now accepts an exact new-platform `remoteRequest.status:error`
with FAILED/no-output as recoverable, and recognizes the new failure wording
for automatic recovery policy. A regression test verifies requeue clears only
the failed remote request, leaves completed siblings intact, and creates no
extra queue rows. The backend was restarted successfully; no further extension
Reload/version change was required. Full tests: 316 JavaScript + 46 collector.

Only original rows 2 and 6 in batch
`7dba8427-f9f3-46a0-85cb-a96789537217` were recovered, once each:

| Row | New remote ID | Result |
| --- | --- | --- |
| 2 | `0923077f-45aa-4076-88d1-0cbbf2fa4990` | PNG + Amazon Analytics READY |
| 6 | `139c0893-f267-4d21-92de-e8a736f195b4` | PNG + Amazon Analytics READY |

Each job has exactly one additional SUBMITTED event, rather than polling its
old failed remote ID or starting another batch. The original four completed
rows retain their exact remote IDs and outputs. Final batch: COMPLETED, 6/6
PNG, zero remaining failures, 6/6 Analytics READY, visibly confirmed in Output
Review. The two successful retries cost two credits, within the 20-credit
audit authorization. The user's original 22-row queue and Etsy library hash
remain unchanged.
