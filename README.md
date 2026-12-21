# abm-mcp

A [Model Context Protocol](https://modelcontextprotocol.io/) server for **Apple Business Manager** (now branded Apple
Business), built on Apple's REST API (`https://api-business.apple.com/v1`). It covers:

- the devices an organisation owns: serial numbers, models, order numbers and dates, purchase source;
- which MDM server each device is assigned to;
- AppleCare and warranty coverage;
- Activation Lock status;
- audit events.

It can also assign devices to an MDM server, or unassign them.

One server talks to **several ABM organisations**, which suits an MSP with one organisation per customer. Every tool
takes an `org` argument. Each organisation has its own API account, token, pacing, time limits and failure tracking,
so one broken organisation never holds up the others. Apple School Manager organisations work too
(`ABM_<NAME>_SCOPE=school`).

- stdio only (`docker run --rm -i`). There is no HTTP listener.
- Reads are marked read-only (`readOnlyHint: true`).
- The two writes, `abm_assign_devices` and `abm_unassign_devices`, are not read-only. On the Cititec MCP host each
  call becomes a proposal, and it runs only after a human approves it.
- Nothing else changes anything. Releasing devices, MDM migration, MDM server changes, blueprints, MDM commands,
  users and webhooks are left out on purpose.
- Private keys, client assertions and access tokens are never returned or logged. The presigned link to an activity
  log is not returned either: the server reads the log itself.

## Configuration

Configuration comes from environment variables. On the Cititec MCP host these are in the service's env file
(root-owned, mode 600):

```
ABM_ORGS=cititec,acme

ABM_ACME_CLIENT_ID=BUSINESSAPI.<uuid>
ABM_ACME_KEY_ID=<uuid>
ABM_ACME_PRIVATE_KEY=<the .pem file, base64-encoded on one line>
ABM_ACME_LABEL=Acme              # optional display name, also accepted as `org`
ABM_ACME_AUTOTASK_ID=12345       # optional PSA company ID, shown by abm_list_orgs
ABM_ACME_SCOPE=business          # optional: business (default) or school

ABM_TIME_ZONE=Australia/Sydney   # dates in results; default UTC
ABM_UNTRUSTED_MARKERS=on         # off removes the <abm-data> wrapper
LOG_LEVEL=info
```

Organisation names use lower-case letters, digits and `-`, are at most 20 characters, and cannot be `all`. Env keys
use the name in upper case with `-` written as `_`.

`ABM_<NAME>_PRIVATE_KEY` can be:

- the `.pem` file base64-encoded on one line (`base64 -w0 key.pem`), which is what the host deploy script writes;
- the PEM text with its line breaks written as `\n`.

Only EC P-256 keys are accepted, and Apple's API account keys are P-256.

All checks run offline at start-up:

- A malformed file stops the server, and the message names the key but never shows its value.
- A key that belongs to no listed organisation is refused.
- No organisation is contacted until a tool asks.

### The API account (one per organisation)

In each customer's Apple Business Manager, someone with the **Administrator** role (in Apple School Manager, the
Administrator) does this:

1. Open **Preferences > API** and create an API account. If it offers a role, give it the narrowest role that still
   allows device assignment.
2. Note the **Client ID** (`BUSINESSAPI.…`) and **Key ID**, and download the **private key** (`.pem`). Apple lets you
   download the key only once.
3. Give the three to the person who installs this server, over a secure channel.

One API account works for one organisation only: Apple has no MSP-wide key. If you revoke the key in ABM, access
stops at once.

### How sign-in works

For each organisation the server:

1. Signs a short-lived (10 minute) ES256 client assertion with the private key. Its header carries `kid` = Key ID,
   and its claims are `iss` = `sub` = Client ID, `aud` = `https://account.apple.com/auth/oauth2/v2/token`, plus `jti`.
2. Exchanges the assertion at `https://account.apple.com/auth/oauth2/token` with `grant_type=client_credentials`
   and `scope=business.api` (or `school.api`).
3. Caches the access token (1 hour) in memory, and gets a new one 60 s before it expires, or once after a 401.

If Apple refuses the account, it is not tried again for 10 minutes.

## Tools

| Tool | Kind | What it does |
|---|---|---|
| `abm_list_orgs` | read | The configured organisations; `check: true` tests each one's sign-in |
| `abm_search_devices` | read | Devices by serials, order numbers, product family, purchase source, assignment status, and dates added or ordered; `org: "all"` with serials finds which customer owns a device; `include_mdm_server` names each device's server |
| `abm_get_device` | read | One serial: every attribute, its MDM server, AppleCare coverage and Activation Lock status |
| `abm_get_applecare` | read | Coverage for up to 25 serials |
| `abm_device_summary` | read | Counts by product family, status and purchase source, and each MDM server with its device count |
| `abm_list_mdm_servers` | read | MDM servers with type, status, device count, default product families and last connection |
| `abm_list_mdm_server_devices` | read | The serials assigned to one MDM server |
| `abm_get_activity` | read | The status of an assign or unassign activity, and Apple's per-device log once it is complete |
| `abm_list_audit_events` | read | Device, AppleCare, account, API account and role events in a time range |
| `abm_assign_devices` | **write** | Assign up to 100 serials to an MDM server (`ASSIGN_DEVICES`) |
| `abm_unassign_devices` | **write**, destructive | Unassign up to 100 serials from an MDM server (`UNASSIGN_DEVICES`) |

Every write first checks that the MDM server exists in that organisation, so that its result can name it. Then it
posts one `orgDeviceActivities` request. Apple processes the activity in the background, so check the outcome with
`abm_get_activity`.

### Limits and failures, per organisation

Apple documents HTTP 429 but no rate limits, so the server stays gentle:

- at most 2 requests in flight per organisation, at least 250 ms apart;
- a 20 s timeout per request, and a 60 s budget per tool call;
- after a 429, a GET is retried once if `Retry-After` is at most 10 s; otherwise the caller gets `rate_limited` with
  the wait (Cititec fleet policy);
- a POST is never retried, and its error says the change may or may not have been made;
- after 5 network or 5xx failures in a row, the organisation is not tried for 2 minutes.

### Untrusted text

Results are wrapped in `<abm-data org="…">` with a note that the content is data. MDM server names, order details,
audit names and activity logs come from customer administrators, resellers and Apple. Boundary tags inside the data
are neutralised. `ABM_UNTRUSTED_MARKERS=off` turns the wrapper off.

## Development

```
npm ci
npm run lint     # type check
npm test
npm run build
```

Releases use semantic-release on `main`, and each release pushes `ghcr.io/cititec-pty-ltd/abm-mcp:<version>`.

## Licence

Apache 2.0. See `LICENSE` and `NOTICE`.
