# lp-pay on our own server

The pay service of the landing pages (course checkout through SUMIT, the buyers list) as one small container,
for the production cluster. It is the same code as the Cloudflare Worker (`src/`), started by `server/main.mjs`
with a SQLite file in place of D1. One test suite runs on both (`npm test`, `npm run test:server`).

It serves the pay API only. The course page itself stays where the landing pages are (GitHub Pages) and calls
this service at the address in `site/assets/config.js` (`pay.endpoint`).

## What it needs

| What | Value |
|---|---|
| Image | built by `.github/workflows/pay.yml` on main: `ghcr.io/apihub-tools/lp-pay:<commit sha>`. From a branch: `docker build -t lp-pay pay/` |
| Runtime | Node 22 (built-in SQLite), no packages, runs as user `node` (uid 1000), listens on `PORT` (8080) |
| Replicas | exactly one (it owns a SQLite file); replace, do not roll two side by side |
| Volume | `/data`, 1 GB is plenty, writable by uid 1000 (`fsGroup: 1000`). The file `lp-pay.sqlite` is the buyers list: back it up with the rest |
| Hostname | its own, for example `pay.apihub.co.il`. Not a path under another site: the buyers list signs in with the browser's password box, and that sign-in must not share an origin with any other page or script |
| In front | our usual proxy with TLS. The buyer's address must arrive in one header our proxy writes: `cf-connecting-ip` behind Cloudflare (default), or set `CLIENT_IP_HEADER` (for example `x-real-ip`) |
| Health | `GET /` answers `{"ok":true,"mode":"test"}` (or `"live"`) |
| Outbound | HTTPS to `api.sumit.co.il` only |

## Settings (environment)

| Name | Needed | What |
|---|---|---|
| `PUBLIC_URL` | always | the public address, nothing after the host: `https://pay.apihub.co.il`. The service refuses to start without it. Links sent to SUMIT (return, callback) start with it |
| `ALLOWED_ORIGINS` | always | where the sale pages are served, comma separated: `https://apihub-tools.github.io` (plus any other host that serves them) |
| `PAY_MODE` | | `test` (default: no card is charged, a stand-in payment page) or `live` |
| `ADMIN_PASSWORD` | secret | password of the buyers list at `/admin` (any user name). Without it the list answers 503 |
| `DELIVERY` | secret, before live | what a buyer gets after paying, JSON: `{"course-sites":[{"label":"…","url":"https://…"}]}` |
| `SUMIT_COMPANY_ID`, `SUMIT_API_KEY` | secret, for live | by reference to the secret that already holds them on this server. They are not copied anywhere else |
| `ORDERS_PER_10_MIN` | | unpaid orders taken from everyone together in ten minutes (default 300) |
| `CLIENT_IP_HEADER` | | see "In front" |
| `PORT`, `DATA_DIR` | | 8080, `/data` |

`PAY_TEST_HOOKS` and `DAILY_AFTER_MS` exist for the tests. Leave them unset.

## Install, in order

1. Run the image in `test` mode with `PUBLIC_URL`, `ALLOWED_ORIGINS`, `ADMIN_PASSWORD` and the volume.
2. Check: `curl https://<host>/` answers `{"ok":true,"mode":"test"}`; `https://<host>/admin` asks for the password;
   the start-up log holds the line `lp-pay is up: …` and no line about a missing setting.
3. Put the address into `site/assets/config.js` (`pay: { endpoint: 'https://<host>' }`), commit, push: the course
   page's buttons now open the order form. Buy once in test mode on the live page and find the order under
   «בדיקות» in the buyers list. The log must not say `a checkout came with no … header`: that line means the
   buyer's address does not reach the service, and all buyers then share one order limit.
4. Going live is the owner's word, not a default: add `DELIVERY`, the two SUMIT settings and `PAY_MODE=live`,
   restart, then one real purchase of ₪9.99 by the owner and its refund in SUMIT.

## What to watch

- Logs, standard error: `refund due:` (a payment that needs a refund by hand, also listed under «להחזר כספי»),
  `order cap reached` (a flood, checkouts are refused while it lasts), `daily run failed`,
  `is valid but names no order` (SUMIT's record of a payment did not carry our order number, so the order was
  not marked paid: tell the developer), `DELIVERY …` (a link that is not a label with an https address is not handed out).
- The file `/admin.csv` holds every order; the page shows the newest 2,000 of a tab.
- `daily run done` once a day and about a minute after every start: SUMIT is asked again about payments it could
  not confirm, unpaid and test orders older than 30 days are deleted, buyers' details older than 7 years are blanked.
- An update is a new image; the data stays in the volume. Back to the previous image is safe: the tables only grow
  by `CREATE TABLE IF NOT EXISTS`.

## Not proven yet

- No real SUMIT payment has gone through this service: every test runs against a stand-in for SUMIT.
  The request it sends and the payment fields it reads (`ID`, `ValidPayment`, `Amount`, `Currency`,
  `ExternalIdentifier`, `DocumentID`) were compared with SUMIT's published API description on 10.12.2026 and are there.
- `IPNURL` (SUMIT's call to the service after a payment) appears only in that description's examples. If SUMIT
  does not call it, a buyer who pays and closes the tab before being sent back stays «ממתין» although the card was
  charged. The first real purchase shows it; the remedy would be to read SUMIT's payments list in the daily run (not built).
- The image is built and smoke-tested by CI; it has not run in the cluster.
