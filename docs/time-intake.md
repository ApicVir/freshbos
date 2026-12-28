# Time from another app

A time tracker, or your own script, can hand BosBooks everything one person logged on a day. BosBooks makes that person's time from that app match: it adds what's new, changes what changed and removes what's gone. Sending the same day again is always safe, so a sync that isn't sure whether a request arrived can just send it again.

## Send a day

```
PUT /api/time-intake/:source/:day
Authorization: Bearer <personal access token>
```

- `source` is a short name for the sending app, such as `acme-timer`: lowercase letters, digits, `.`, `_` and `-`. Keep it the same every time.
- `day` is the day in the sending app, as `YYYY-MM-DD`.

The time is logged for the person the token belongs to. They need access to Time Tracking, and the token must be allowed to make changes.

```json
{
  "entries": [
    {
      "externalId": "84112",
      "startedAt": "2026-11-03T15:00:00Z",
      "duration": 5400,
      "note": "Homepage draft",
      "billable": true,
      "projectSourceId": "12"
    }
  ]
}
```

| Field             | Needed | Notes                                                                                     |
| ----------------- | ------ | ----------------------------------------------------------------------------------------- |
| `externalId`      | Yes    | The entry's id in the sending app                                                         |
| `startedAt`       | Yes    | With a time zone, as above. A time without one is read in the business's time zone        |
| `duration`        | Yes    | Seconds. BosBooks keeps time in whole minutes                                             |
| `note`            | No     |                                                                                           |
| `billable`        | No     | A new entry is billable unless this is `false`                                            |
| `projectSourceId` | No     | The project in BosBooks (`GET /api/resources/projects`). Its client is the entry's client |
| `clientSourceId`  | No     | For time on a client without a project                                                    |
| `serviceSourceId` | No     |                                                                                           |

Send the **whole day** each time: an entry that was there before and isn't in the list is removed, and an empty list clears the day. Leave out timers that are still running. A day holds up to 500 entries.

On an entry that's already in BosBooks, a field you leave out stays as it is. Send `null` to take off a project, client or service.

## The answer

```json
{
  "ok": true,
  "data": [{ "externalId": "84112", "status": "added", "timeEntrySourceId": "57" }]
}
```

| Status         | Meaning                                                                                                        |
| -------------- | -------------------------------------------------------------------------------------------------------------- |
| `added`        | A new time entry                                                                                               |
| `changed`      | The time entry was updated                                                                                     |
| `unchanged`    | The same as last time. An edit made in BosBooks since then stays                                               |
| `removed`      | No longer in the day, so its time entry was deleted                                                            |
| `deleted_here` | Someone deleted the time entry in BosBooks. It isn't brought back                                              |
| `refused`      | Not saved, and `error` says why. The rest of the day still is. It's tried again the next time you send the day |

Billed time is never changed or removed. It's `refused` until it's taken off its invoice, or marked unbilled if someone marked it billed by hand. Time on a retainer can still change until the period's excess hours are invoiced. Time logged by hand, by someone else or by another `source` is never touched.

An entry that moves to another day keeps its time entry, as long as its `externalId` stays the same and its new day is sent before its old one.
