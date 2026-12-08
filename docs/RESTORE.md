# Restoring from a backup

A backup is a folder holding `mailroom.db` (everything the app knows), an `uploads` folder if any pictures were uploaded, and, unless `APP_SECRET` is set in the environment, `secret.key` (which unlocks the saved sending keys). The app writes one every day into `<data folder>/backups` and keeps the newest seven. Copy them off the machine: a disk that dies takes its own backups with it.

## What a restore brings back, and what it loses

A restore puts the app back to the moment the backup was taken. Two things follow.

- **Mail that was waiting then is waiting again.** If it has gone out since, restoring would send it a second time. That is why the steps below start the app with sending held.
- **Anything that happened after the backup is gone.** New sign-ups, edits, and above all unsubscribes, bounces, spam reports and STOP replies to texts. People who said stop after the backup would be subscribed again. Step 6 puts those back.

## Steps

1. Stop the app.
2. Keep the broken data. Move `mailroom.db` out of the data folder together with `mailroom.db-wal` and `mailroom.db-shm` if they exist: after a crash those two can hold the newest unsubscribes and delivery records, and step 6 may need them. Do not delete anything until the restore is checked.
3. Put the backup's `mailroom.db`, its `uploads` folder (if it has one) and `secret.key` (if it has one) into the data folder.
4. Set `HOLD_SENDING=1` and start the app. While it is set no email or text leaves, live or practice, and "Send test" is refused. `/api/health` shows `"sending": "held (HOLD_SENDING=1)"`.
5. Sign in and open each brand's Outbox, filtered to **Waiting**. Compare it with everything your sending service (and Twilio, for texts) shows it accepted since the backup, whether delivered, still pending or deferred. Anything it already accepted must not go again:
   - One email or text: open it in the Outbox and press **Cancel this email** (or text).
   - A whole campaign: open the campaign and press **Cancel the rest**. Emails already sent stay sent and the waiting ones are skipped. Pausing it, or switching the brand to test mode, only holds them: they go out when it is resumed.
   - An automation: the Outbox shows only the step that is waiting now. People part-way through a run will get later steps too, timed from today, even if they already got them before the trouble. Pause the automation, and before turning it back on check its runs on each person's page against what was already delivered.
6. Put back the stops that came in after the backup.
   - Email: in Resend (or your mail service), export the bounces and complaints since the backup date. Add those addresses, and anyone who unsubscribed in that time (the broken database or your inbox may tell you who), in Settings > Blocked and account, one address per line.
   - Texts: in Twilio, list the numbers that replied STOP since the backup date, and set each of those people's texts to unsubscribed on their page under People. This reaches only people who are in the restored copy. A number that is not there (someone added after the backup) has no page to set; keep that list, and do not import those people with text consent later.
7. Remove `HOLD_SENDING` and restart. Watch the Outbox for a few minutes.

## On Railway

The data folder is the volume mounted at `/data`.

1. Service > Variables: add `HOLD_SENDING=1`.
2. The files must be swapped while the app is not running. In Service > Settings, clear the healthcheck path (a sleeping service cannot answer it, so the deploy would fail), set the start command to `sleep infinity` and redeploy. The Console is then open but the app is not writing.
3. Service > Console:

   ```sh
   ls /data/backups
   mkdir /data/broken
   mv /data/mailroom.db /data/mailroom.db-wal /data/mailroom.db-shm /data/broken/ 2>/dev/null
   cp /data/backups/<backup folder>/mailroom.db /data/mailroom.db
   cp -r /data/backups/<backup folder>/uploads /data/ 2>/dev/null
   ```

   If the backup has a `secret.key` and `/data/secret.key` is missing or different, copy that across too.
4. Set the start command and the healthcheck path (`/api/health`) back, redeploy (still with `HOLD_SENDING=1`), and carry on from step 5 above.

If the volume itself is gone, attach a new one, upload the off-site copy of the backup (unpack the `.tar.gz` from the private backup link), and follow the same steps.

## Practise once

A backup nobody has restored is a guess. Once, on a spare machine: download a backup, start a second copy of the app on it with `HOLD_SENDING=1` (and the same `APP_SECRET` value, if the live app sets one; without it the saved sending keys cannot be read), sign in, and check the people count, the automations and that Settings > Sending still shows the service as connected. Then delete the copy.
