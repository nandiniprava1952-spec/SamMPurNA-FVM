# SamMPurna Field Visit Monitoring: State/District PWA

## Files
| File | Goes where |
|---|---|
| `index.html`, `sw.js`, `manifest.webmanifest`, `icons/` | GitHub Pages repo root (all four together) |
| `backend/Code.gs` | Google Apps Script (bound to a Google Sheet). No password in it. |
| `users_import.csv` (separate download) | Imported into the Sheet as the `Users` tab: the State login + 30 district logins (hashes only) |
| `district_logins_PRIVATE.csv` (separate download) | The passwords. Keep private, never commit. |
| `seed_DO_NOT_PUBLISH/seed_visits.csv` | Your existing 44,581 visits, to upload once from the Admin tab. Never commit to a public repo. |

## 1. Backend (no setup step)
1. New Google Sheet (keep it private) → **Extensions → Apps Script** → paste `Code.gs`.
2. **Deploy → New deployment → Web app** · Execute as **Me** · Access **Anyone** → authorise when asked → copy the `/exec` URL.
3. In the Sheet: **File → Import → Upload** `users_import.csv`.
   - Import location: **Insert new sheet(s)**, and untick **Convert text to numbers, dates and formulas**.
   - Rename the new tab to exactly **`Users`**.
   - (If a `Users` tab already exists because the URL was opened first: select that tab and choose **Replace current sheet** instead.)

The other tabs (Visits, Staging, Log) and the secret key are created automatically on first use.
After any later edit of `Code.gs`: **Deploy → Manage deployments → Edit → New version**.

## 2. Front end
1. In `index.html`, set `API_URL` to the `/exec` URL.
2. Push the four items above to GitHub Pages.
3. Open the site → sign in as `state` with the password from `district_logins_PRIVATE.csv`.

## 3. First use
1. State login → **⚙ Filters → ⬆ Upload CSV / XLSX →** `seed_visits.csv` → **Replace all cloud data** (first load only). Later uploads: **Add new rows (skip duplicates)**.
2. Give each district its own row from `district_logins_PRIVATE.csv` (username + password + the site URL). Then delete the file. The State admin resets passwords in **Admin → Users**; a temporary password still forces a new one at first sign-in.
3. Install: Android/desktop Chrome shows **Install**; iPhone: Share → Add to Home Screen.
4. Later: **Admin → Users** to add, reset or deactivate logins. **Create logins for all districts** only adds districts that have none (those get a temporary password they must change).

## Roles
| | State | District |
|---|---|---|
| Data received | all districts | only their district (filtered on the server) |
| Tabs | Overview, District/Block matrix, Monitors, **Admin** | Overview, Block matrix, Monitors |
| Upload / manage users | yes | no |

## Releases
Edit files, bump `VERSION` in `sw.js`, push. Open apps show "A new version is ready, Reload".

## Known limits
- Sign-in needs internet. After that the app opens offline from the device copy and re-syncs when online.
- Sessions last 7 days (`TOKEN_HOURS`). Changing a password or deactivating a user ends their sessions.
- The device keeps a copy of that user's data until they tap **Sign out**.
- Two admins uploading at the same moment can mix chunks; upload one at a time.
- If every State password is lost: in the Sheet's `Users` tab delete all rows below the header and re-import `users_import.csv`.

## Place names on records
The Records tab shows a place name (locality, district) above the coordinates for geo-tagged visits. Names are looked up from OpenStreetMap (Nominatim) for the 50 rows on screen, at most 1 per second, and cached on the device (IndexedDB), so each spot is fetched once. Needs internet for the first lookup; cached names work offline. CSV/Excel exports include a **Place** column filled from names already looked up. Search box also matches place names.

## Uploading new data
Use **⚙ Filters → ⬆ Upload CSV / XLSX** (State only). Pick the file, then **Add new rows (skip duplicates)**. A row counts as a duplicate when all 10 fields match a row already in the cloud (date, district, block, visit type, level, designation, team, monitor, lat, lon). Each existing row cancels one identical uploaded row, so re-uploading the same file adds 0, an overlapping file adds only the new rows, and genuinely repeated identical visits inside one file are kept. **Replace all cloud data** is only for a full reset. After updating `Code.gs`: Deploy → Manage deployments → Edit → New version.

## Full visit details (Records → View)
Every column of the uploaded CSV/XLSX is now stored per visit (Visits sheet, column K "Extra") and shown in **Records → View**. After updating `Code.gs` deploy a **new version**. Rows uploaded earlier have no details: upload the CSV again with **Add new rows** and the existing rows are filled in (no duplicates are created).

## ODK Central auto-sync (optional)
Pulls new submissions from ODK Central into the Visits tab every 15 minutes. Collectors keep using ODK Collect; the dashboard fills itself.
1. Central: create a **read-only web user** for the project (Project > Users: role "Data Collector" cannot read data; use a web user with read access to the form, e.g. Project Viewer).
2. Apps Script > Project Settings > **Script properties** > add: `ODK_URL`, `ODK_PROJECT`, `ODK_FORM`, `ODK_USER`, `ODK_PASS`, and `ODK_SINCE` (date of your last CSV upload, `YYYY-MM-DD`, a day or two earlier is safe).
3. In the editor pick **odkTest** > Run. Approve the permissions. Open **Execution log**: it must say "Connected" and show a mapped row with a date and district.
4. Pick **odkSync** > Run once. Check the log (`fetched N, added M`). The first run skips visits already uploaded from CSV.
5. Pick **odkInstallTrigger** > Run once. It now syncs every 15 minutes.
6. Deploy > Manage deployments > Edit > New version (so the web app has the new permissions).
Only NEW submissions are pulled. Edits or deletions made later in Central are not reflected; re-upload a CSV in Admin if you need that. Never put the ODK password in index.html.

Admin tab (State) shows the sync status: last run time, reports added today, running total from ODK, and any error. The total counts from the day odkSync first ran with this version.

## QR code and share link
The login screen has a **QR code & link** button and the header has a ▦ button. They open a QR code for the app's web address, with Share, Copy link, Download QR and (when the browser allows it) Install here. Open the app from its real GitHub Pages address when you use it, because the QR encodes whatever address the page was opened from.

## Team members (all names on a team visit)
Each visit can list up to 4 monitors (name 1 is the lead). The new **Members** column in the Visits sheet holds names 2-4, joined with `|`.
- After pasting the new `Code.gs` and deploying a **New version**, open Apps Script and run **backfillMembers** once. It fills Members for visits already in the Sheet. If the log says "Stopped", run it again.
- New CSV/XLSX uploads and the ODK sync fill Members automatically.
- Records tab: new **Team members** column. Monitors tab: every person on a visit is counted, with an **As lead** column. Unique monitors, the matrix and exports count everyone.

## Team members column (Records)
The names of monitors 2-4 are stored per visit in column L (**Members**). Rows saved before that column existed show "—". Now:
- Records fills the names itself for the team visits on screen (one lookup per page, from each visit's full details), so no manual step is needed to see them.
- **Add new rows** (re-uploading the CSV) also fills Members for rows already in the Sheet.
- To fill every row at once, run `backfillMembers()` once from the Apps Script editor (run again if it says "Stopped").
- If a row's details disappeared after an earlier **Add new rows**, run `repairMisplacedExtra()` once, then `backfillMembers()`. An older version wrote the details JSON into column L instead of column K (Extra); the repair moves it back.
After updating `Code.gs`: Deploy → Manage deployments → Edit → New version, then push `index.html` and `sw.js`.

## Styled Excel downloads
All XLSX downloads (Filtered visits / Block matrix / Monitors, District report, Findings) are formatted: title banner with the active filters, coloured header row, banded rows, frozen header, filter dropdowns, Visited / Not visited colouring, red-to-green scale on % columns, bold TOTAL row and print-ready landscape pages. This uses ExcelJS, loaded from cdnjs the first time you export (cached for offline afterwards by the service worker). If it cannot load, the app falls back to the plain, unformatted XLSX. Exports over 5,000 rows keep the header, frozen row, filters and widths but skip per-row banding and borders so they stay fast on phones. CSV is plain text by nature and cannot carry formatting; it keeps the UTF-8 BOM so Excel shows names correctly.

## Visit photos
Photos are stored in a private Drive folder (`SamMPurna_FVM_Photos`, created automatically in the Drive of the account that owns the script) and shown under **Photos** in Records → View.
1. Paste the new `Code.gs`. In the Apps Script editor run **photoAuth** once and approve the Drive permission. Then Deploy → Manage deployments → Edit → New version.
2. Push the new `index.html` and `sw.js`.
3. State login → **📷 Upload photos ZIP** (next to the CSV upload) → pick the export ZIP (its `media` folder). Photos are shrunk in the browser (max 1600 px, JPEG) and saved under their original file names, which are what the visit data's photo columns contain. Re-selecting a ZIP skips photos already uploaded.
4. HEIC photos (iPhone format) can only be converted by browsers that can open them (Safari); elsewhere they are reported as failed.
District users see photos only for their own district's visits (checked on the server).

Note: **⬆ Upload CSV / XLSX** and **📷 Upload photos ZIP** now live in the **Admin** tab (Cloud data card), which only State users see.

---
## Update v66 — compact, self-healing uploads (redeploy the backend!)

Big CSV uploads were slow because every row's full details were sent and stored as ~3.5 KB of JSON. Uploads now compress them (about 4× smaller: ~162 MB → ~44 MB for 48k rows, ~58 batches instead of ~378).

1. **Apps Script:** replace the code with `backend/Code.gs` from this package → **Deploy → Manage deployments → ✏️ Edit → Version: New version → Deploy** (keep the same web-app URL).
2. **App:** publish `index.html` and `sw.js` (service worker `smp-fvm-v66`); reopen the app so it updates.
3. Upload as usual. A new **Keys** sheet appears automatically — it lists the field names used by compressed rows. **Do not edit, sort or delete it.**

Older rows (plain JSON) keep working; new rows are stored as `z2:…` in the Extra column. If the new app is used against an old backend it falls back to the standard (slower) upload by itself.

**Stall protection (v66):** every upload request now has a 150-second timeout and is retried automatically (4 tries) on timeouts, network drops and Google "busy" replies. Batches are written to fixed positions, so a retry can never create duplicate rows, and the final merge refuses to run if the number of rows that arrived differs from the number sent. The screen is kept awake during an upload where the browser allows it.

**ODK sync troubleshooting:** if Admin shows "Could not reach the ODK server … Address unavailable", open Apps Script, select the function `odkDiagnose`, press Run, then View → Logs. It tells you whether the server is down, its DNS/certificate is broken, or its firewall blocks Google, or whether it is actually fine and the failure was temporary. The sync keeps its position, so nothing is lost and it catches up automatically.

---
## Update v68 — designation field rebuilt (from the XLSForm)

The form (`field_visit_tool.xlsx`) takes `designation1` from `designation1.csv` and opens a free-text box (`other_desig1`) when "other" is picked. The app used to show only the code, so ~18% of visits were just "other". Now (in the app **and** in the backend ODK sync):

1. The form's own choice is shown with a readable name (e.g. `Block_Programme_Manager` → *Block Programme Manager*; spelling duplicates such as *Block Account(s) Manager*, *MO AYUSH / Medical Officers AYUSH* are merged).
2. If "other" was picked, the typed text is standardised (CHO, MPHS, MPHS (F), MPHW (M)/(F), PHEO, STLS, Superintendent, ADPHO, DPHO …).
3. Anything not recognised (place names, "VHSND", etc.) stays **Other**. The original text is still in the visit's full details.

The rules are the `DZ_FIX` (code → name) and `DZ_RULES` (free text → name) tables in `index.html` and `backend/Code.gs`; edit them in both places to rename or merge a designation. Visits already stored in the cloud keep their old label until re-uploaded with **Replace all**.

## Designation filter includes team members
The Designation filter, the Top designations chart and the District report's designation counts now count a visit under **every** designation on it (lead + team members). Member designations are kept in a new Visits column (M, "MemberDesig"), in the same order as the Members column.
After pasting the new Code.gs and deploying a **New version**, run **backfillMembers** once (again if it says "Stopped") to fill it for visits already in the Sheet. New uploads and the ODK sync fill it automatically.

## BPHO / Medical Superintendent
The designation code `BPHO`, the old "BPHO (Medical Supervisor)" and anything typed under "other" that says "Superintendent" now all show as **BPHO or Medical Superintendent** (the form's own wording). Rows already in the Sheet are relabelled on the fly when the app loads, so no re-upload is needed; just paste the new Code.gs and deploy a New version.

## Pause / resume the ODK sync
Admin tab (State) > Cloud data has a **⏸ Pause ODK sync** button (it turns into **▶ Resume ODK sync**). While paused the 15-minute timer does nothing and the status line shows "ODK sync is PAUSED". Nothing is lost: submissions wait in ODK Central and the next run after Resume pulls everything that arrived meanwhile. You can also run **odkPause** / **odkResume** from the Apps Script editor.
