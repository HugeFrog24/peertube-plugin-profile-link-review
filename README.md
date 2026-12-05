# PeerTube Profile Link Review

Review local account descriptions, channel descriptions, and channel Support text for backlink and contact signals without automatically banning or hiding anyone. Works on **stock PeerTube 8.3 or newer**.

## What it does

- Scans account descriptions, channel descriptions, and channel Support/funding text as separate review items. HTTP(S) links, bare domains, email addresses, and phone-like text appear as review signals. Ordinary text can also be shown for manual review. A legitimate funding link is a clue for a human reviewer, never an automatic sanction.
- Shows a redacted text preview, detected hostnames, and the account owner's current video and authored-comment counts. Counts provide context; zero activity is not a spam verdict.
- Lets an administrator approve or flag the **current text of each item**. A later edit to that field invalidates its decision. On stock PeerTube, these are review records and do not change the page's visibility.
- Lets an administrator send a finding to PeerTube's shared moderation queue as a pending account report. Sending is manual and separate from optional email alerts.
- Offers an optional scheduled check for later edits and optional alerts by email, Telegram, or both. All are off until configured.
- Shows an **Alert monitor** panel with the last completed check, backlog, last check error, email queue time, and Telegram queue status.
- Offers a **Check session IP** button for an administrator's manual investigation. It shows an active session's login or last-activity IP, which may differ from the registration IP. The lookup checks at most 200 of the newest active sessions and says when older sessions were not checked.

The plugin never automatically deletes, bans, suspends, or locks out users.

## Install

**Release status:** This README describes the `0.1.1` source. If npm or your instance still offers only `0.1.0`, that package is an earlier snapshot. Check the [published versions](https://www.npmjs.com/package/peertube-plugin-profile-link-review?activeTab=versions), or install the current checkout from a path on the PeerTube server as described in the [developer documentation](https://github.com/HugeFrog24/peertube-plugin-profile-link-review/blob/main/docs/DEVELOPMENT.md).

To install the latest published version, open **Administration → Settings → Plugins/Themes → Search plugins** in PeerTube, search for **Profile Link Review**, and install `peertube-plugin-profile-link-review`. PeerTube's plugin index may take about a day to list a newly published npm package.

An administrator who has configured the [PeerTube CLI](https://docs.joinpeertube.org/maintain/tools) can install the npm package before it appears in search:

```sh
peertube-cli plugins install --npm-name peertube-plugin-profile-link-review
```

After installation, open the plugin's settings to find the link to **Profile link review**, or visit `/my-account/p/profile-link-review` while signed in as an administrator. Select **Scan local profiles**. The table starts with text that has review signals. **Show text without signals** reveals ordinary prose for manual review; **Show approved text** reveals completed decisions. An item already sent to the moderation queue stays visible even if later approved. A channel can appear twice: once for its description and once for its Support text. Account and channel rows show their own avatars beside the handle when available. Administrators and moderators are excluded by default.

The completion message distinguishes **local channels** from all **listed channels** inspected. PeerTube includes followed remote channels in that list, but the review table uses only local profiles.

## Review page at a glance

1. Select **Scan local profiles** to load accounts and channels.
2. Read the redacted preview, signals, and owner activity before choosing **Approve description** or **Flag description**. Support rows have their own **Approve Support text** and **Flag Support text** controls.
3. Use **Send to moderation queue** for a finding that needs shared review. **Check session IP** fetches session information only when selected.

The review-page illustrations use fixed sample profiles from the local mock. Your instance's colors follow its PeerTube theme. Each image has a built-in outer margin so controls and text stay clear of its edges.

When PeerTube leaves less room for the review table, rows become labeled cards so profile names and actions stay readable beside the instance sidebar.

**Desktop example — review page after a scan**

<img src="https://raw.githubusercontent.com/HugeFrog24/peertube-plugin-profile-link-review/main/docs/images/review-desktop.png" alt="Desktop review page after a mock scan, showing the Scan local profiles button and review actions" width="900">

**Phone illustration — one review card with mock data**

<img src="https://raw.githubusercontent.com/HugeFrog24/peertube-plugin-profile-link-review/main/docs/images/review-mobile.png" alt="Illustration of one mobile review card showing a sample account, redacted link signal, activity counts, and review actions" width="320">

Use **Approve description** or **Flag description** after inspecting the profile. These actions record a decision only for the exact text reviewed. The plugin checks that the description has not changed before saving a decision.

Channel Support text is reviewed separately from the channel description. Approval of one does not approve the other. The Support button can be a normal way for a creator to request funding; check the context before flagging or reporting it.

Use **Send to moderation queue** when the current text needs shared review. The plugin rechecks the reviewed field and remembers the returned report ID, so a second click on the same text opens the existing report rather than creating another. Channel findings become reports on their owner's account because PeerTube has no channel report type; the report reason identifies the channel and whether the finding is in its description or Support text. The reason includes signal categories, not the reviewed text, links, or contact details. Administrators' reports enter the queue but PeerTube does not send new-report notifications for them. The control is available for items with signals or a manual flag, and never reports staff profiles.

If the connection fails after sending a report request, the plugin may not know whether PeerTube created the report. The page says the outcome is unconfirmed, links to the moderation queue, and pauses that button until you scan again. Check the queue before retrying so a lost response does not lead to a duplicate report.

## Optional alerts

To receive alerts, turn on **Email alerts**, **Telegram alerts**, or both in the plugin settings. Each switch reveals only its own destination fields. Save valid destinations, test them from the review page, then set **Check changed profiles for review signals** to every 5, 15, or 60 minutes. The switches control delivery independently of scanning. Turning a switch off keeps its saved destination for later use but stops new delivery through that method; a mail job already queued may still finish. Existing configured destinations remain on when upgrading from a version without switches. Checks can run without either destination, but findings already checked will not be sent to a destination added later. The check starts from activation and processes a bounded number of local profiles per run. It does not send an initial backlog of alerts for existing descriptions. Turning checks off stops an in-progress scan before its next finding; an alert already being sent may still finish. Re-enabling starts a new baseline. Channel update hooks provide a faster check and combine rapid edits to one channel; an unusually large burst falls back to the scheduled check. Account edits rely on the schedule because stock PeerTube has no self-edit action hook for account descriptions. On PeerTube 9 installations with secondary processes, channel updates and deletions are forwarded to the primary monitor.

For email, turn on **Email alerts**, set **Send review emails to**, check PeerTube's mail delivery, and select **Send test email** on the review page. PeerTube queues the mail job; confirm arrival in the inbox.

For Telegram, create a bot with [BotFather](https://core.telegram.org/bots/features#botfather), open a private chat with it or add it to a private moderator group, then turn on **Telegram alerts** and set **Telegram bot token** and the numeric **Telegram review chat ID** in the plugin settings. A person must start a private chat with the bot before it can message them. The `t.me` chat URL shows the bot username, not the numeric chat ID; after sending `/start`, read `message.chat.id` through Telegram's [getUpdates API](https://core.telegram.org/bots/api#getupdates) without sharing your bot token. Select **Send test Telegram alert** on the review page and confirm it appears in the intended chat. The token is a secret; keep access to PeerTube's plugin settings restricted. The plugin sends one-way Bot API messages and needs no incoming webhook. It accepts numeric chat IDs only, including negative group IDs, so it cannot be aimed at a public `@username` by accident. Telegram alerts include signal types and a button to the current admin review view, without profile text or contact details. Link previews are disabled.

**Telegram illustration — synthetic channel finding**

The wording and button label match a plugin alert. The chat layout is an illustration; your Telegram client and bot name or avatar may look different.

<img src="https://raw.githubusercontent.com/HugeFrog24/peertube-plugin-profile-link-review/main/docs/images/review-telegram.png" alt="Illustrated Telegram chat with a synthetic channel Support-text alert, signal types, and a Review in PeerTube button" width="440">

Configure mail delivery in PeerTube as well. An alert opens the exact account or channel field in a focused review view, without scanning the whole instance. It shows the current text and warns if it changed since the alert. Alerts include signal categories and a text digest in the private review link, not profile text, URLs, email addresses, phone numbers, or IP addresses. A metadata edit may alert on existing text because PeerTube's update timestamp covers more than description edits.
Channel Support alerts focus the Support text and use its own digest and review state. The channel update hook checks it soon after a save; the scheduled check also covers later edits. A Support link can be legitimate, so an alert only asks for review.
Before queuing an alert, the plugin rechecks that the local text and owner role still match the finding. If someone edits or removes it during a check, the old finding is skipped and a later check can inspect the new text.

<img src="https://raw.githubusercontent.com/HugeFrog24/peertube-plugin-profile-link-review/main/docs/images/review-alert.png" alt="Focused review page opened from a sample alert, showing one current profile and its review actions" width="900">

**Email illustration — actual PeerTube mail template with synthetic data**

<img src="https://raw.githubusercontent.com/HugeFrog24/peertube-plugin-profile-link-review/main/docs/images/review-email.png" alt="Sample Support-text alert rendered by stock PeerTube, including its instance icon, review button, and notification settings footer" width="720">

PeerTube adds the logo and notification footer to plugin email automatically. Its generic **View in your notifications** footer does not mean this plugin created a native PeerTube notification; use the email's **Review this Support text** button to open the finding.

Sending a finding to the moderation queue does not change or disable these background email alerts.

The **Alert monitor** panel on the review page shows whether scheduled checks and each destination are configured. Select **Configure alerts** to open the plugin settings; the status updates when you return to the review page. You can also select **Refresh status**. The panel warns if no check has completed in more than two configured intervals, including after checks are first enabled. Its counts cover records checked in the last completed run, not every profile on the instance. “Email job queued” means PeerTube accepted a mail job. “Accepted by Telegram” means its API accepted a message. Neither confirms that a person read it.

Telegram alerts wait in a small persistent queue when they cannot be sent immediately. The plugin sends at most one every 3.2 seconds and follows Telegram's rate-limit delay. At most 128 findings can wait; a full queue pauses new alert processing until room is available. If the chat or token changes, old queued alerts are discarded rather than redirected to the new destination. A network timeout can have an uncertain outcome, so the plugin records it without automatically sending a possible duplicate. The panel shows queued, discarded, and failed-send information without exposing credentials. Test alerts contain no profile finding, wait for the real queue to empty, and are limited to one attempt every five minutes.

After setting a valid alert address, select **Send test email** to check delivery without changing a profile. This works even when scheduled checks are off. It sends a message only to the configured address and allows one attempt every five minutes. A “queued” result means PeerTube accepted the job; confirm delivery in the inbox. The test never creates a review finding or moderation report.

## Scope and privacy

This is a **review tool** on stock PeerTube. It does not mask profile text, return 404 for profiles, prevent indexing, or change the native user list. Manual flags and zero activity counts never trigger automatic enforcement. A future visibility policy needs PeerTube hooks that cover both accounts and channels while allowing owners to see and correct their own pages.

Previews hide complete links and bare-domain paths, but PeerTube still stores and serves the original descriptions and Support text. Session IPs are fetched only after an administrator clicks the lookup button; the plugin does not store or log them or query external IP services automatically. PeerTube sorts active sessions by creation time, so an account with more than 200 active sessions may have later activity on an older session; the page warns when the lookup is incomplete. The lookup links to IPinfo and AbuseIPDB open only if the administrator chooses one.

When a local account or channel is deleted, the plugin clears its saved review decision, moderation-report reference, and alert marker after PeerTube confirms the deletion. Cleanup coordinates with an active check so an already loaded description cannot restore the marker. Existing native abuse reports remain under PeerTube's own moderation and retention rules.

For source code, testing, architecture, and the experimental HTML-hook proposal, see the [developer documentation](https://github.com/HugeFrog24/peertube-plugin-profile-link-review/blob/main/docs/DEVELOPMENT.md). Report problems in [GitHub Issues](https://github.com/HugeFrog24/peertube-plugin-profile-link-review/issues).
