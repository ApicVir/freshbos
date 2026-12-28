# Plugins

A plugin connects another app to BosBooks. The first one is **Toggl**: your clients and projects go to Toggl, and the time you track there comes back every hour.

A plugin only proposes. It gets the names of your projects and hands back time. BosBooks checks what it hands back and saves it as if you had logged it yourself, so your permissions, billed time, history and webhooks work as usual.

## Turn plugins on

Plugins run in [Dynamic Workers](https://developers.cloudflare.com/dynamic-workers/), a Cloudflare sandbox that needs the Workers Paid plan. Without it, everything else in BosBooks works as before.

1. Set [`SETTINGS_ENCRYPTION_KEY`](configuration.md), so the keys people enter are stored encrypted.
2. Deploy with plugins on: `BOSBOOKS_PLUGINS=1 pnpm run deploy`. Set `BOSBOOKS_PLUGINS=1` for every later deploy too, or plugins go off again. The connections are kept.

To try them on your own computer: `BOSBOOKS_PLUGINS=1 pnpm run dev`.

## Connect Toggl

Go to **Settings → Plugins**, choose **Connect** beside Toggl, and paste your Toggl API key. Each person connects their own account, because a key only shows its owner's time.

- A client or project that Toggl already has under the same name is used. The others are made there.
- The first sync brings over the last 30 days. Time you already logged in BosBooks by hand would then be in twice, so delete one of the two.
- Finished time on those projects comes over. A running timer comes over once you stop it.
- Changes and deletes in Toggl from the last 30 days carry over too. Time you deleted in BosBooks stays deleted.
- Billed time is never changed. The page says so when Toggl's version differs.
- **Disconnect** forgets the key. The time that came over stays.
- Changing the key or workspace keeps the time already imported. After you switch back or reconnect, syncing resumes for each entry when Toggl sends it again. If you deleted it in Toggl while disconnected, the copy in BosBooks stays.

Restoring a backup disconnects everyone's plugins, because keys aren't in backups. Connect again afterwards: nothing is brought over twice.

## What a plugin can and can't do

|              |                                                                                   |
| ------------ | --------------------------------------------------------------------------------- |
| Your books   | It has no access. It gets only what its permissions name.                         |
| The internet | Only the hosts in its manifest, over https. Redirects aren't followed.            |
| Your key     | BosBooks adds it to each request on the way out, and blanks it out of the answer. |
| Your browser | No plugin code runs there. BosBooks draws the settings page from the manifest.    |
| Updates      | A plugin changes only when you update BosBooks.                                   |

## Write a plugin

A plugin is a folder in `plugins/` with two files, and a line in `src/server/plugins/catalog.ts`. [`plugins/toggl`](../plugins/toggl) is a complete one.

### `plugin.json`

| Field                                  | What it holds                                                                                                |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `manifestVersion`                      | `1`                                                                                                          |
| `id`, `name`, `version`, `description` | Who it is. The `id` is also the source its time is kept under.                                               |
| `hosts`                                | Up to five host names it may reach. No wildcards, ports or IP addresses.                                     |
| `permissions`                          | `projects:read` (names of projects and their clients) and `time:write` (add, change and remove its own time) |
| `key`                                  | The `label` and `help` shown beside the key field, and the `header` and `prefix` the key is sent with        |
| `settings`                             | Extra text fields: `id`, `label` and `help`                                                                  |

A field, permission or host BosBooks doesn't know is an error.

### `index.js`

One exported function, in plain JavaScript without imports:

```js
export async function sync({ projects, from, to, state, settings }) {
  const res = await fetch(`https://api.timer.example/time?from=${from}&to=${to}`);
  if (!res.ok) throw new Error("The timer app didn't answer.");
  // ...
  return { entries, state, notes };
}
```

It gets:

- `projects`: the active projects the person can see, as `{ id, name, client: { id, name } | null }`
- `from` and `to`: the time to look at, as UTC instants
- `state`: what it returned as `state` last time, or `null`
- `settings`: what the person filled in

It returns:

- `entries`: **everything** the person logged in that time, each with `externalId`, `startedAt` (with a time zone), `duration` in seconds and, if it has them, `note`, `billable`, `projectSourceId`, `clientSourceId` and `serviceSourceId`. An entry this connection brought over before and isn't in the list is removed. Make each `externalId` unique in the whole app, not only in one account or workspace.
- `state`: anything it wants to remember, as JSON, up to 256 KB
- `notes`: up to ten short remarks to show on the page

When something goes wrong, throw an error: its message is shown to the person, and nothing in the books changes. Never return an empty list for an answer you couldn't read.

A run may take a minute, one second of computing and 200 requests.
