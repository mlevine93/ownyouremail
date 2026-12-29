# Install Own Your Email

Own Your Email is one Node program and one SQLite file. Pick where it runs:

| Where | Cost | Good for |
|---|---|---|
| [Railway, one click](#one-click-railway) | Hobby plan, about $5 a month (check [railway.com/pricing](https://railway.com/pricing)) | Most people. No server to look after |
| [Railway, by hand](#railway-by-hand) | Same | People who want their own fork to change the code |
| [Any server with Docker](#docker-on-your-own-server) | A small VPS is typically a few dollars a month | People who already run a server |
| [Your own computer](#try-it-on-your-own-computer) | Free | Trying it out. Cannot go live |

All of them need a sending service as well. Read [SENDING.md](SENDING.md) before you go live.

---

## One-click Railway

About 3 minutes. You need a [Railway](https://railway.com) account.

1. Click [![Deploy on Railway](https://railway.com/button.svg)](https://railway.com/deploy/akZG9w?referralCode=7CpDFq) and then **Deploy**.
2. Railway builds Own Your Email with permanent storage at `/data`, a public address, and a random `SETUP_TOKEN`. Wait until the service shows **Online** (a couple of minutes).
3. Open the service → **Variables** → copy the value of `SETUP_TOKEN`.
4. Open the address shown under the service name. On **Set up Own Your Email**, enter your email, a password of at least 10 characters, and the `SETUP_TOKEN` value.

Done. Next: [add your first brand](#after-installing).

To change the code yourself later, use **Eject** in the service's Settings → Source, which copies the repository into your own GitHub.

---

## Railway by hand

About 10 minutes. You need a [GitHub](https://github.com) account and a [Railway](https://railway.com) account.

### 1. Copy the code to your GitHub

Fork this repository (the **Fork** button at the top of its GitHub page). Railway will build from your copy, and you can pull in updates later.

### 2. Create the project

1. In Railway, click **New** → **GitHub Repository** and pick your fork.
2. Railway creates a service and starts building. The first build fails with "No disk attached". That is expected: Own Your Email refuses to run without permanent storage, so nothing can be lost.

### 3. Add permanent storage

1. Right-click the service → **Attach volume**.
2. Mount path: `/data`. Press Enter.

Everything Own Your Email knows lives on this volume: people, emails, history, and the secret key that protects your stored passwords.

### 4. Give it a public address

1. Open the service → **Settings** → **Networking** → **Generate Domain**.
2. Port: `8080`. Click **Generate Domain**.

You get an address like `yourapp-production-1234.up.railway.app`. Unsubscribe links, tracking and sign-up forms point at it. You can add your own domain here later (for example `mail.yourbusiness.com`).

### 5. Set two variables

Open **Variables** → **New Variable** and add:

| Name | Value |
|---|---|
| `PORT` | `8080` |
| `SETUP_TOKEN` | A long random code you make up and keep private. It is asked for once, when you create the owner account. |

To make a random code in a terminal:

```
node -e "console.log(require('crypto').randomBytes(18).toString('base64url'))"
```

Railway may suggest `PUBLIC_URL` and `HOST` variables it found in the code. **Do not add them.** Own Your Email reads Railway's own address, and the suggested `PUBLIC_URL` (localhost) would break every link in your emails.

### 6. Deploy

Click **Deploy** at the top of the canvas. When it turns green, open your address. You should see **Set up Own Your Email**.

### 7. Create the owner account

Enter your email, a password of at least 10 characters, and the `SETUP_TOKEN` code. After this the code is never used again.

Next: [add your first brand](#after-installing).

---

## Docker on your own server

Needs Docker and a domain pointed at the server, with HTTPS in front (Caddy, nginx or your host's proxy).

```
git clone https://github.com/mlevine93/ownyouremail.git
cd ownyouremail
docker build -f docker/Dockerfile -t ownyouremail .
docker run -d --name ownyouremail --restart unless-stopped \
  -p 127.0.0.1:4455:4455 \
  -v ownyouremail-data:/data \
  -e PUBLIC_URL=https://mail.yourbusiness.com \
  -e SETUP_TOKEN="paste-your-random-code-here" \
  -e TRUST_PROXY=1 \
  ownyouremail
```

Point your HTTPS proxy at `127.0.0.1:4455`. With Caddy the whole config is:

```
mail.yourbusiness.com {
  reverse_proxy 127.0.0.1:4455
}
```

Without Docker: install Node 22.13 or newer, copy `.env.example` to `.env`, fill it in, and run `node server/index.js` under a process manager such as systemd. Keep `MAILROOM_DATA` on a disk that survives restarts.

---

## Try it on your own computer

Needs [Node](https://nodejs.org) 22.13 or newer.

```
git clone https://github.com/mlevine93/ownyouremail.git
cd ownyouremail
node server/index.js
```

Open http://localhost:4455. No setup code is needed on your own computer.

Automations and campaigns run in **test mode**: their emails are written to the Outbox instead of being sent. A brand cannot go live from `localhost`, because the links inside its emails would point at your computer. One exception: if you connect a sending service, the **Send a test** button does email the address you type in.

---

## After installing

1. **Add a brand** (one per business): name, From name and address, postal address (the law requires one in marketing email), colors.
2. **Connect sending**: [SENDING.md](SENDING.md).
3. **Bring your subscribers**: People → Import. Leave "Start automations" off for people already on your list.
4. **Build automations and emails**, and read them in the Outbox while the brand is in test mode.
5. **Connect your website**: Settings → Connect your website → New key, then the examples in the [README](../README.md#connect-your-website) and [API.md](API.md).
6. **Invite others**: Logins → Invite someone. Each person sees every brand or only the ones you choose.
7. **Go live**: Settings → Test mode or live → Go live.

Texting is optional: see [TEXTING.md](TEXTING.md).

Moving from another tool? See [Moving from another tool](../README.md#moving-from-another-tool).

## Backups

Everything is in the data folder (`/data` on Railway). **Back up the whole folder, never single files**: recent changes live in `mailroom.db-wal` until the app stops cleanly, so a copy of `mailroom.db` on its own can be missing data or even empty. The folder also holds `secret.key` (without it, saved sending keys can no longer be read and tracked links in emails already sent stop working) and `uploads/` (pictures used in your emails). If you set `APP_SECRET` instead, keep a copy of that value: it replaces `secret.key`. If you set `MAILROOM_DB`, back up that file's folder too.

### Automatic daily copies

The app backs itself up. About once a day the background worker writes one complete, checked copy of the database plus `secret.key` and the uploads into a dated folder: `backups/backup-YYYY-MM-DD-HH-MM-SS` inside the data folder (`/data/backups` on Railway). The first one is taken shortly after the app starts. The newest 7 are kept; an older one is removed only after a new one has passed its check. `BACKUP_KEEP` changes the number (1 to 60) and `BACKUP_DAILY=off` turns the job off.

**These copies sit on the same disk as the live data.** They protect you from a bad update or a damaged database. They do not protect you from losing the disk, the server or the hosting account. For that, keep a copy somewhere else:

- **Download it from the app.** Sign in as the owner, open **Logins**, and press **Download newest** in the Backups card (or open `https://your-address/api/admin/backups/latest.tar.gz` in the same browser). You get the newest backup as one file. Only the owner can download it. Do this on a schedule that matches how much you can afford to lose, and keep the file private: it holds every brand's people and the key that unlocks your saved sending keys.
- **Fetch it on a schedule with the backup link.** In the same Backups card, press **Create backup link**. You get one line of the form `https://your-address/backup/latest.tar.gz#<long secret>`, shown once. The part after `#` is the secret. A scheduled job sends it as a header, so it never appears in an address or a server log: `curl -fsS -H "Authorization: Bearer <long secret>" -o backup.tar.gz https://your-address/backup/latest.tar.gz`. Anyone with the secret can download your whole list and its keys, so keep it in a private file. **Cancel link** or **Replace link** stops the old one at once. A restored backup never brings a link back.
- `GET /api/admin/backups` (owner, signed in) lists the backups with their time and size, and shows the reason if the last attempt failed. `/api/health` reports `last_backup`, so an uptime checker can warn you when it goes stale.
- **Get told when something stops.** Point an uptime checker at `https://your-address/api/health/alerts`. It answers 200 when all is well, and 503 with a list of `problems` when email is stuck or keeps failing, marketing is paused, a campaign stopped itself, sending is on hold, or the daily backup is not working. Have the checker reach you some way other than this app's own email. Leave your host's health check on `/api/health`: a paused brand must not stop a new version from starting. Text messages are not watched.

To restore from a downloaded file, unpack it and follow [Restoring](#restoring) with the files inside its `backup-...` folder.

### By hand

A backup on demand, which works while the app is running:

```
node server/cli.js backup /path/to/keep/backups
```

It writes the same kind of dated folder. With no folder given it goes to `backups` in the data folder, beside the daily ones. Copy that folder off the machine.

- **Railway, Pro plan:** the service's **Backups** tab takes volume backups. Turn on a schedule.
- **Railway, Hobby plan:** the Backups tab can only show and restore backups; creating one or setting a schedule needs Pro. The automatic daily copies above still run and land in `/data/backups` on the volume. Download one from the app regularly so a copy exists off Railway. You can also take one by hand in the service's **Console** tab. Plain `node` is not on the path there, so run `$(readlink /proc/1/exe) server/cli.js backup` (run this way on Railway on 2026-12-02).
- **Your own server (Docker):** stop it for a few seconds, archive the volume, start it again. Own Your Email picks up where it left off.

  ```
  docker stop ownyouremail
  docker run --rm -v ownyouremail-data:/data -v "$PWD":/backup alpine tar czf "/backup/ownyouremail-$(date +%F).tgz" -C /data .
  docker start ownyouremail
  ```

  Then copy the `.tgz` file off the server. Without Docker, either run the backup command above, or stop the app, copy the whole data folder, and start it again.

## Restoring

1. Stop the app.
2. Empty the data folder and put every file from the backup into it (`mailroom.db`, `secret.key`, `uploads/`).
3. Start the app, sign in, and open the Outbox to check your history is there.

With Docker:

```
docker stop ownyouremail
docker run --rm -v ownyouremail-data:/data -v "$PWD":/backup alpine sh -c "rm -rf /data/* && tar xzf /backup/ownyouremail-DATE.tgz -C /data"
docker start ownyouremail
```

The app refuses to start if it finds a database without its `secret.key`, so a half-restored backup cannot quietly break your saved keys. Test a restore once before you need it.

## Locked out

- **A teammate forgot their password:** the owner opens Logins and makes them a new-password link.
- **The owner forgot theirs:** on the machine the app runs on (in Railway: the service's shell), run `node server/cli.js reset-owner-password`. It prints a link that works once, for one hour.

## Updating

Back up before every update, and read [CHANGELOG.md](../CHANGELOG.md) for anything a version asks you to do.

- **Railway, one click:** the service's Settings → Source → **Check for updates**.
- **Railway, by hand:** on GitHub, click **Sync fork** on your copy. Railway rebuilds on its own.
- **Docker:** `git pull`, `docker build -f docker/Dockerfile -t ownyouremail .`, then `docker stop ownyouremail && docker rm ownyouremail` and run the same `docker run` command as before. The data stays in the `ownyouremail-data` volume.

The database updates itself on start. Going back to an older version after that is not supported: the app refuses to open a database made by a newer one. Restore the backup you took instead.

When the app is told to stop, it finishes the message it is in the middle of sending first (up to 25 seconds).

## Settings reference

| Variable | What it does |
|---|---|
| `PUBLIC_URL` | The address inboxes reach. Not needed on Railway |
| `SETUP_TOKEN` | One-time code for creating the owner account. Required on a public server |
| `PORT` | Port to listen on. Default 4455 |
| `HOST` | Listen address. Default `127.0.0.1`, which is right behind a proxy on the same machine. `0.0.0.0` in a container; set for you on Railway |
| `MAILROOM_DB` | Optional path for the database file. Default: `mailroom.db` in the data folder |
| `TICK_MS` | How often the background worker runs, in milliseconds. Default 5000 |
| `ALLOW_LOCAL_LIVE` | `1` lets a brand go live on a localhost address. For development only |
| `ALLOW_PRIVATE_SMTP` | `1` allows a mail server on a private or local address. Off by default |
| `ALLOW_NEW_SECRET` | `1` starts with a new `secret.key` when the old one is lost. Saved sending keys must be entered again |
| `BACKUP_DAILY` | `off` stops the automatic daily backup. Default: on |
| `BACKUP_KEEP` | How many automatic backups to keep, 1 to 60. Default 7 |
| `MAILROOM_DATA` | Data folder. Default `./data`; the volume on Railway |
| `APP_SECRET` | Optional. If unset, one is made and kept in the data folder |
| `ANTHROPIC_API_KEY` | Optional. Lets Claude read the columns of an imported contact file, so an opt-out is recognised whatever the other tool called it. It is sent column names and the few different words in consent columns, never rows, emails or phone numbers. You check its answer before anything is saved. Without it, a short word list is used and you pick the rest. It also lets Claude read each email when you open Review and approve, and point out problems. It is sent the email with a made-up name, never who gets it. Each use costs a little on your Anthropic account |
| `MANAGED_RESEND_KEY` | Optional. A full-access Resend key held by whoever runs this copy. When set, brands can pick included sending and never need their own Resend account. Leave unset when self-hosting for yourself. See [SENDING.md](SENDING.md#included-sending-hosted-copies) |
| `MANAGED_WEBHOOK_SECRET` | The `whsec_` signing secret of one Resend webhook pointed at `https://<your address>/hooks/resend-managed`, so bounces and spam reports from included sending reach the right brand |
| `MANAGED_MONTHLY_LIMIT` | Emails each hosted account may send through included sending per calendar month (UTC), shared by all its brands; a brand outside a hosted account counts alone. Default 20000; `0` means no cap |
| `MANAGED_REGION` | Resend region for new sending domains. Default `us-east-1` |
| `MANAGED_SHARED_DOMAIN` | Optional. A subdomain you own, such as `send.example.com`, verified once on the `MANAGED_RESEND_KEY` account (Settings has an owner-only setup that shows the records). When set, every new brand sends at once from `<brand>@<this domain>` with its own name on the email and replies going to its maker, with no DNS of its own |
| `MANAGED_SHARED_LIMIT` | Emails each brand may send per month from the shared address. Default 1000; `0` means no cap. A brand whose bounces pass 5% or spam reports pass 0.3% (after 50 emails in 30 days) is paused until the owner resumes it |
| `TRUST_PROXY` | `1` behind a proxy that adds the visitor's address to `X-Forwarded-For` (the last entry is used). On by default on Railway |
