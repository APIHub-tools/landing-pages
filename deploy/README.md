# The course product on its own server

The sale page of the course, its checkout (SUMIT) and the buyers list run on one server under one domain.
Nothing else is needed for it to work: no Cloudflare Worker, no GitHub Pages, no part of the main APIhub
system, no computer at home. This folder is everything that puts it on a server and keeps it there.

## What runs

Two containers, started by Docker Compose (`compose.yaml`, project `course`):

| Container | What it is |
|---|---|
| `app` | `pay/` of this repo on Node 22 with its built-in SQLite, no packages. It serves the pages (`site/course/` at `/`, `site/assets/` at `/assets/`), the checkout and, on a second port, the buyers list. Runs as user 1000. Built on the server from the checkout, one image per commit (`course-app:<commit>`) |
| `caddy` | Caddy 2.11.9. HTTPS with a certificate it gets and renews itself (Let's Encrypt), http is sent to https, responses are compressed |

A systemd timer (`course-update.timer`) runs `update.sh` every minute. That script keeps the server on the
tested commit of this repo and starts again whatever stopped.

## Install

On an Ubuntu server, as root, with git, Docker and its compose plugin installed
(`apt-get install -y git docker.io docker-compose-v2`):

```
git clone https://github.com/APIHub-tools/landing-pages.git /opt/course/repo
/opt/course/repo/deploy/install.sh course.example.com
```

`install.sh` creates the folders, writes `/opt/course/.env` (test mode and a random password for the buyers
list; it does not print it), starts the product, installs the timer and prints what to check. It installs no
package. A second run changes nothing that is already there. It stops before starting anything when port 80,
443 or 8443 is taken by another program on the server: Caddy needs them for itself.

The server follows branch `live`. That branch appears with the first push to `main` that CI has tested
(see "How an update reaches the server"). To follow another branch, give it as the second argument or
write its name into `/opt/course/ref`.

## DNS and ports

- One `A` record for the domain to the server's address. DNS only: no proxy or CDN in front (Cloudflare's
  orange cloud off). Caddy needs to be reached directly to get its certificate, and it counts the address a
  connection comes from as the buyer's address.
- No `AAAA` record. Over IPv6 Docker shows every buyer to Caddy as one address, and the limit of orders per
  address would then be shared by all of them.
- Open in the firewall: 80 and 443 (tcp, and 443 udp for HTTP/3) and 8443 (the buyers list).

## Where things are

Everything is under `/opt/course`:

| Path | What |
|---|---|
| `repo/` | the checkout of this repo. Never edit it: `update.sh` overwrites it |
| `.env` | the settings, readable by root only. Every setting: `env.example` |
| `data/lp-pay.sqlite` | the database: every order and buyer |
| `backups/` | copies of the database written by the app: one file per day, `lp-pay-YYYY-MM-DD.sqlite`, today's written again every hour, kept for `BACKUP_KEEP_DAYS` days (`install.sh` writes 7) |
| `ref` | the branch this server follows (`live` when there is no such file) |
| `bad` | a commit that did not start here (see "When a commit does not start") |
| `update.log` | what `docker compose` printed in the last update |

The certificates are in the Docker volume `course_caddy_data`. They need no backup: Caddy gets new ones.

## Restore the database

```
systemctl stop course-update.timer            # or it starts the app again within a minute
cd /opt/course
repo/deploy/compose.sh stop app
cp backups/lp-pay-2026-12-10.sqlite data/lp-pay.sqlite
rm -f data/lp-pay.sqlite-wal data/lp-pay.sqlite-shm
chown 1000:1000 data/lp-pay.sqlite
repo/deploy/compose.sh start app
systemctl start course-update.timer
```

Orders taken after that copy was written are not in it. Payments themselves are also in the SUMIT account.

The copies are on the same disk as the database. They protect against a damaged file or a mistake, not
against the loss of the server: copy `/opt/course/backups` to another machine as well (see "Not done yet").

## How an update reaches the server

1. A push to `main` that touches `pay/`, `site/course/`, `site/assets/` or `deploy/` starts the workflow `pay`.
2. It runs the tests, then brings the whole stack up on the runner the way the server does (`update.sh`,
   domain `localhost`) and buys once in test mode through Caddy (`smoke.sh`).
3. When both pass, it moves branch `live` to that commit.
4. Within a minute the server's timer sees the new commit, builds its image, starts it and waits until the
   app answers with that commit at `/healthz`.

So a change of a text on the page is: edit `site/course/index.html`, push to `main`. It is live a few
minutes later (the CI run plus up to a minute), and `curl https://<domain>/healthz` shows the commit.
The build on the server copies files into an image and installs nothing, so it takes seconds.

Nothing here deploys or depends on the main APIhub system, and an APIhub deploy does not touch this product.

### When a commit does not start

If the app does not answer as the new commit (within 90 seconds, or at once when it crashes at start),
`update.sh` writes one `FAILED` line with the app's last words, records the commit in `/opt/course/bad`,
starts the image of the commit that ran before and says so. Measured with a syntax error in the app: the
site answered 502 for about 3 seconds. The commit in `bad` is not tried again until the branch moves;
`update.sh --apply` tries it at once.

### Roll back

`git revert <commit>` on `main` and push. The revert goes through CI and reaches the server like any update.

## Change a setting

Edit `/opt/course/.env`, then:

```
/opt/course/repo/deploy/update.sh --apply
```

It starts the app with the new settings and checks that it answers. When it does not (for example `DELIVERY`
is not JSON: the app refuses to start), it prints the app's message and `THE SITE IS DOWN`, and the site
stays down until the file is fixed and the command is run again. So keep the terminal open until it says `live:`.

Values with spaces, quotes, `#` or `$` go in single quotes; `env.example` shows `DELIVERY`.

## Logs

```
/opt/course/repo/deploy/compose.sh logs -f app        # the app: orders it could not settle, errors
/opt/course/repo/deploy/compose.sh logs caddy         # certificates, connection errors
journalctl -u course-update                           # what the updater did, and runs that failed
/opt/course/repo/deploy/compose.sh ps                 # what runs, and whether the app is healthy
```

Container logs are kept by Docker, at most 5 files of 10 MB each. Caddy writes no access log on purpose:
the address of an order's page carries that order's token. The updater writes to the journal only when it
does something or fails; the usual run every minute leaves no line.

Lines of the app worth acting on: `refund due:` (a payment that needs a refund by hand; also listed under
«להחזר כספי» in the buyers list), `order cap reached` (a flood: checkouts are refused while it lasts),
`daily run failed`, `the copy of the database failed`, `is valid but names no order` (tell the developer).

## What restarts what

| What happens | Who brings it back | How fast |
|---|---|---|
| the app process crashes or is killed (out of memory) | Docker (`restart: unless-stopped`) | seconds |
| the server reboots | Docker starts both containers | with the boot |
| the app hangs: runs but does not answer | Docker marks it `unhealthy` after about a minute, the next `update.sh` run restarts it | up to 2 minutes |
| a container was stopped (`docker kill`, `compose.sh stop`) | the next `update.sh` run starts it | up to a minute |

For work on the server that needs the product stopped, stop the timer first: `systemctl stop course-update.timer`.

## Monitoring

Point an HTTP monitor at `https://<domain>/healthz` and let it look for the text `"ok":true`. The answer is
`{"ok":true,"revision":"<commit>","mode":"test"}`; the app answers 500 there when it cannot read its database.
uptime-kuma on this server can do it (monitor type "HTTP(s) - Keyword"). A monitor that runs on the same
server does not notice that the server itself is gone, so one from outside is better.

A run of the updater that failed shows in `journalctl -u course-update -p warning`, and
`systemctl is-failed course-update` says `failed` until the next run that succeeds.

## Going live

1. Install in test mode (the default). No card is charged: buyers see a stand-in payment page.
2. `/opt/course/repo/deploy/smoke.sh` buys once in test mode through the public address and looks the order
   up in the buyers list. Then buy once by hand on the page and find the order under «בדיקות».
3. Only on the owner's typed word: put `SUMIT_COMPANY_ID`, `SUMIT_API_KEY`, `DELIVERY` and `PAY_MODE=live`
   into `/opt/course/.env`, run `update.sh --apply`, check that `/healthz` says `"mode":"live"` and that the
   app's log has no line about a missing setting.
4. One real purchase by the owner, and its refund in SUMIT.

## Not proven yet

- The stack has run on a Mac (Docker Desktop) and, installed by `install.sh` with the timer running, in an
  Ubuntu 24.04 container with systemd and Docker. It has not run on the real server. Not seen yet: a
  Let's Encrypt certificate for a real domain (the tests use Caddy's own authority for `localhost`), and
  whether ports 80, 443 and 8443 are free on that server.
- The workflow `pay` has not run on GitHub in this form. In particular the step that moves branch `live`
  uses the workflow's own token. GitHub may refuse that push when the commits it moves over change a file
  under `.github/workflows/`. The job then fails visibly and the server stays on the commit before; move the
  branch by hand with `git push origin main:live`.
- No real SUMIT payment has gone through this service: every test runs against a stand-in for SUMIT.
  The request it sends and the fields it reads were compared with SUMIT's published API on 10.12.2026.
- `IPNURL` (SUMIT's call to the service after a payment) appears only in the examples of that API. If SUMIT
  does not call it, a buyer who pays and closes the tab before being sent back stays «ממתין» although the
  card was charged. The first real purchase shows it.

## Not done yet

- A copy of `/opt/course/backups` on another machine.
- The monitor itself (the address to watch is above).
