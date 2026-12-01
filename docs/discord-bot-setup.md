# Setting up the Discord bot

How to get `champctl-bot` running, from an empty Discord server to a driver
uploading their own livery. Follow it in order; each step checks the one before
it.

This is the operator's runbook. Why the design is shaped this way — the identity
mapping, the size limits, the credential split — is
[`docs/discord-livery-upload.md`](discord-livery-upload.md). Full flag lists are
in [commands.md](commands.md#champctl-bot).

## What you end up running

Three processes, and the split between them is the point rather than an
accident of deployment:

| Process | Holds | Does |
| --- | --- | --- |
| `champctl-bot serve` | Discord token | Answers `/livery`. Writes uploads to the queue. |
| `champctl-liveries --drain --push --watch` | ACSM credentials | Takes the queue and puts it on the game server. |
| `champctl-upload` | nothing | Serves one-time upload links and the carset download. |

**No process holds two of those things, and there is no flag that would give it
them.** The bot cannot write to your game server; the upload server — the one
facing the open internet — has nothing worth stealing. What they share is one
SQLite file, and that is deliberately the only thing they share.

You need the first two. The third is optional and covered in step 8.

## Before you start

- champctl installed, with `acsmBaseUrl` set in your league profile and the
  championship export readable — `champctl-liveries <championship-id> --drain`
  with no `--push` is a preview that reads it and writes nothing. The bot is a
  front end for machinery that has to work first.
- Permission to add an application to your Discord server.
- A championship in ACSM with an entry list. Drivers claim names off it, so an
  empty entry list means nobody can claim anything.

## 1. Create the application

At <https://discord.com/developers/applications>, **New Application**, name it
whatever the league should see. Under **Bot**, **Reset Token**, and copy what it
gives you — Discord shows it once.

Put it in the environment:

```sh
export CHAMPCTL_DISCORD_TOKEN='…'
```

**There is no `--token` flag,** and that is on purpose: a token on a command
line is in your shell history and in every `ps` listing on the box. `champctl-bot`
errors if you try.

You do not need to enable any Privileged Gateway Intents, and you should not.
champctl requests none unless you set `qualiVoiceMove` (step 11), and then only
`Guilds` and `GuildVoiceStates`, which aren't privileged: intents are a
subscription to events, and interactions arrive without one. The roles and channel an upload clamp checks come in the
interaction payload rather than from `GuildMembers`.

This is why `/livery upload` takes an attachment rather than a zip posted as an
ordinary message. Reading it off a message would need `MessageContent`, which is
privileged — and would let this token read every message in every channel it can
see. Asking for nothing means the token can do nothing but talk and answer.

## 2. Invite it to your server

**OAuth2 → URL Generator.** Tick two scopes:

- `bot`
- `applications.commands` — **easy to miss, and the failure is confusing.**
  Without it the bot logs in fine and then cannot register `/livery`; you get
  `Could not register commands in guild …` at startup. If you already invited it
  without this, re-invite with the box ticked — the same URL over an existing
  install just adds the scope.

Under bot permissions, **Send Messages** is enough. Open the generated URL and
add it to the server.

If you will run `announce` or `standings`, check the announcement channel too.
Most leagues
stop members posting there, and a channel-level deny beats the server-wide
grant — so give the bot's role **Send Messages** on that channel itself, or its
posts fail with `Missing Permissions`.

## 3. Collect the ids

In Discord, **User Settings → Advanced → Developer Mode** on. Then right-click:

- the **server** → Copy Server ID — this is `guildId`
- the **admin channel** → Copy Channel ID — this is `adminChannelId`
- the **announcement channel**, if you will run `announce` or `standings` → Copy
  Channel ID — this is `announceChannelId`

All are 17–20 digits. A name or a link will fail at post time, on a job nobody
is watching.

Make the admin channel one the league cannot read. Claim announcements name
Discord accounts alongside entry list names, and the nightly report quotes the
entry list — none of it is secret, since the ACSM export is public, but "these
three people are about to be dropped from the grid" is not a thing to say in
front of everyone before anyone has looked at it.

The announcement channel is the opposite: the one drivers read. The two never
stand in for each other. A command whose channel is not set refuses rather
than borrowing the other one, since the only way to get that wrong is to post
the entry list to the league.

## 4. Configure the profile

In your league profile (`profiles/batl.json`, or your own):

```json
"discord": {
  "adminChannelId": "1234567890123456789",
  "announceChannelId": "9876543210987654321",
  "trophyChannelId": "1122334455667788990",
  "guildId": "1234567890123456789",
  "livery": {
    "channelIds": ["1234567890123456789"],
    "roleIds": ["1234567890123456789"],
    "autoApply": false
  }
}
```

Ids live in the profile rather than the environment because a channel id is
league configuration, not a secret. The token is the secret.

Three things to get right:

- **`livery` must be present or `serve` refuses to start.** Absent means the
  league has no self-serve uploads, and champctl would rather not start than
  register commands that accept anything from anyone.
- **`channelIds` and `roleIds` are ANDed, and an empty or absent list means
  unrestricted.** Worth reading twice: set `roleIds` and leave `channelIds` out
  and you have accepted uploads in every channel the bot can see. Setting
  `roleIds` also confines uploads to the server, since a DM has no member and no
  roles for a clamp to check.
- **Leave `autoApply` off for now.** Step 7 turns it on, once there is something
  to apply the uploads.

`championshipId` is optional. The bot works out which championship uploads
belong to from the manager, and refuses when the answer is ambiguous — nought
unfinished championships and two are both cases where quietly choosing one puts
a livery on the wrong car. If you run a second series, or set up next season
while this one races, pin it here. A pin lapses when its championship finishes:
the bot then uses the one still running and tells the admin channel.

## 5. Decide where the shared database lives

All three processes open the same SQLite file. It holds the queue, the claims
and the upload tokens, and it is what the credential split is built on.

```sh
export CHAMPCTL_STORE=/var/lib/champctl/liveries.db
```

Without it, each process defaults to `data/liveries/liveries.db` **relative to
its own working directory** — which is the one way to get three processes
quietly using three different databases, where the bot accepts uploads that the
drain never sees. Set it explicitly, to an absolute path, in every unit or shell
that starts one of them.

## 6. Register the commands

Check the wiring before committing to a long-running process:

```sh
champctl-bot serve --register-only
```

It connects, publishes `/livery`, prints `Registered /livery in <guild>`, and
exits. `/livery` should appear in Discord immediately — commands are registered
per guild rather than globally precisely so they update the moment this runs,
instead of propagating on Discord's schedule and leaving drivers a renamed
option for an hour.

Then start it properly:

```sh
champctl-bot serve
```

It prints where uploads are going and stays up until stopped. Run it under
systemd or whatever supervises the rest of your league; it exits cleanly on
SIGINT and SIGTERM, closing the database last so the drain never reads a queue
whose write-ahead log was not checkpointed.

At this point drivers can claim and upload, and **nothing reaches the game
server yet.** That is the next step, not a fault.

## 7. Run the drain

This is the process that holds ACSM credentials, and the only one that writes to
the game server:

```sh
export CHAMPCTL_USERNAME='…'
export CHAMPCTL_PASSWORD='…'
champctl-liveries --drain --push --watch
```

Given no championship it applies whatever is queued, each to the championship
the bot queued it for, so there's nothing to change when a season ends.

Do one pass by hand first, `champctl-liveries <championship-id> --drain --push`
for the championship with uploads waiting, and read what it says before letting
it loop.

Liveries appear at the next practice start. The drain never restarts a practice
session — a driver uploading at 8pm must not be able to disconnect everyone in
practice over a cosmetic change — and the bot's reply tells them so.

Every championship save is checked after it lands. champctl backs the
championship up first (logged in, beside the queue database) and compares it
afterwards; if anything besides the liveries changed, or the check couldn't run,
liveries stop for that championship — the watcher stays up and writes nothing —
until someone restores it from the backup the error names and presses Resume on
the championship in champctl web, or runs
`champctl-liveries <championship-id> --clear-halt`.

**Now turn on `autoApply`** in the profile and restart the bot. The setting is
only ever a promise about this drain, and the bot checks rather than trusts it:
it looks for a heartbeat the drain writes on every pass, including empty ones,
and if the last one is more than 30 minutes old it goes back to telling drivers
an admin will apply their upload. So `autoApply` with no watcher running does
not mislead anyone — but it does not do anything either.

## 8. Optional: the upload server

Two things need this, and both are the same problem — a file too big for a chat
client to carry:

- a driver whose zip is over their Discord tier's ceiling, which Discord refuses
  on their machine before the bot ever hears about it
- the carset: every livery at once, so larger by construction than any single
  upload

```sh
champctl-upload --port 8477 --host 127.0.0.1
```

Bind it to localhost and put a TLS terminator in front. **The link has to be
https** — the token travels in the URL, so plain HTTP puts a bearer credential in
every proxy log between the driver and the server, and champctl refuses to mint
a link that would rather than downgrading quietly. `http://localhost` is allowed
while you are developing.

Then point the bot at it:

```json
"livery": { "uploadBaseUrl": "https://liveries.example.com" }
```

Restart the bot, and `/livery upload-url` and `/livery carset` start working.
A mount path is fine — `https://example.com/champctl/` works, and champctl
matches the links it minted under it.

## 9. Check it end to end

As a driver, in a channel the clamp allows:

1. `/racer claim` with your name **exactly** as the entry list spells it. The
   admin channel gets a line saying who claimed what, and whether the sign-up
   form agrees. That announcement is the whole verification story — read it.
2. `/livery upload` with a zip of your skin folder: a `.dds`, its
   `preview.jpg`, and `ui_skin.json`.
3. `champctl-liveries <id> --claims` should list you.
4. Within an interval or two, the drain logs what it applied.
5. `/livery carset` hands back everyone's liveries as one archive for Content
   Manager, if you set up step 8.

Replies are ephemeral — only the driver sees them. Refusals name what was wrong
with the file, so a driver can fix it without an admin.

## 10. The nightly report, the weekly announcement and the standings

Separate from all of the above and worth having regardless: `champctl-bot
report` posts what gridmom found into `adminChannelId`. It is a one-shot command
for cron or a timer, not a service, and it needs no `guildId` and no `livery`
section.

```sh
champctl-bot report
```

Exit codes let a timer decide whether to page anyone: `0` nothing worth
reporting, `1` warnings only, `2` at least one error or a championship that
could not be read, `3` the run itself failed. `--dry-run` prints what it would
post and talks to nobody.

`champctl-bot announce` posts the next round — track, quali time, format and a
link to the championship — into `announceChannelId`. Also one-shot and also
for cron: run it once a week and it takes the next round with no results whose
quali hasn't gone by, so the entry needs no round number.

```sh
champctl-bot announce <championship-id> --dry-run
```

It exits `0` when it posts, and also when the season has nothing left, so a
weekly entry doesn't start failing after the last race. It exits `2` for a
round given by number that has been raced, has gone by or doesn't exist, and
for a championship it can't read. ACSM has its own Discord integration and
may already say some of this; `discord.announce` in the profile turns parts
off, and [configuration.md](configuration.md) lists them.

`champctl-bot standings <championship-id>` posts the championship table into
`announceChannelId` — ACSM's own numbers where the manager serves them, worked
out from the export where it doesn't. It exits `0` when it posts or nobody has
scored yet, `1` when it posted but ACSM's numbers and champctl's disagree —
worth a look, since one of them is wrong — and `2` when there is nothing it can
honestly post. The export fallback refuses the parts of ACSM's scoring nobody
has measured; [commands.md](commands.md#standings) lists which, and why.

`champctl-bot trophies` posts a finished championship's top three into
`trophyChannelId` — BATL's #trophy-room — as an image of ACSM's own podium
cards: each driver's car in their skin, "1st Place", their name. A
multi-class championship gets one image per class. Run it nightly; it posts a
championship once, the night after its last round, and remembers that it has
in the database `--store` names. Only championships that finished in the past
week count (`--days` changes that), so the first night doesn't post every
season the league has run. `champctl-bot trophy <championship-id>` posts one
on demand, whether or not it has been posted before. With `postStandingsWhenRaced`, `serve`
posts the podium itself straight after the last round's standings, and the
nightly run is only a backstop. After each earlier round it tells `adminChannelId`
about any skin a driver is set to that has no preview on the server: its card
on the podium would be blank.

```sh
champctl-bot trophy <championship-id> --dry-run --out podiums/
```

draws it without posting, and saves the image to look at first.

The bot needs **Attach Files** in that channel as well as Send Messages.

## 11. Optional: Pit Lane to Race Control at qualifying

With this in the profile, `serve` moves everyone in one voice channel to
another when a round's qualifying starts:

```json
"qualiVoiceMove": {
  "fromChannelId": "1234567890123456789",
  "toChannelId": "9876543210987654321"
}
```

It goes by the session actually starting rather than the clock. From 15
minutes before the scheduled quali, it reads the round's export once a minute
until ACSM records that qualifying has started, which is usually a few minutes
late. If the bot comes up more than 10 minutes into a quali, it leaves people
where they are.

The bot needs **Move Members**, and **Connect** on both channels. A move that
fails is reported in `adminChannelId`.

## 12. Optional: standings when a round has been raced

With this in the profile, `serve` posts a championship's standings to
`announceChannelId` as soon as a round's event has finished:

```json
"postStandingsWhenRaced": true
```

"Finished" is ACSM stamping the event complete, which it does when the last
session ends: after the second race on a night with two, not after the first.
The bot looks every two minutes, posts each round once, and never posts a round
that finished before it started watching, so a restart doesn't repeat last
week's. A round that finished while the bot was down isn't posted; `docker
compose run --rm standings` posts it by hand.

## 13. Optional: incident reports

With the race recorder running ([spectator.md](spectator.md)), drivers can
report an incident with `/incident report`:

- **race**: picked from the qualifying sessions and races recorded in the last
  two weeks, timed in the league's time zone, which is named: Discord doesn't
  tell a bot a driver's own.
- **what**: a contact the recording caught between them and someone else, or
  "Something else", which also needs **other_driver** and **when**, the time
  into the session as the replay shows it (`12:59`). With **when** typed
  first, the other drivers are listed nearest them at that moment first.
  Anything typed in **what** rather than picked counts as "Something else",
  and **other_driver** takes a typed name, or enough of one to be only theirs.
- **description**: what happened, in their own words.

A driver has to have claimed their name with `/racer claim` first: that's how
the bot knows which car was theirs, and who the other driver is in Discord.

Each report starts as a draft: a channel in the category, `draft-3-ana-bo`,
that only the reporter and the bot can see. The bot posts the report, what the
recording shows about the moment (the speeds, the gap, any track skips
nearby) and an overhead video of both cars. For a contact the recording
caught, it adds a suggested call where one of its rules fits, and a drawing of
the approach. Last come two buttons:

- **Open incident** numbers it, renames the channel `incident-12-ana-bo`, lets
  the stewards and the other driver in, mentions the other driver, and links a
  replay clip to watch in the game. From here it's an incident.
- **Withdraw** deletes the channel and the draft's clip and video. Nobody else
  saw it.

To correct a draft, the reporter reports the same moment again: the new draft
replaces the old one. A draft nobody opens is withdrawn after 24 hours. Until a
draft is opened, `/replays` neither lists nor serves its clip or video.
Members with Administrator, or Manage Channels on the category, see every
channel whatever its permissions say, drafts included.

A driver can have three reports open at once, drafts included; the stewards
deciding one makes room for another.

A steward closes it with `/incident decide`, in that channel. The decision is
recorded and posted, both drivers are mentioned, and the channel goes
read-only, is renamed from `incident-12-ana-bo` to `closed-12-ana-bo` and,
with `closedCategoryId`, moves to that category, still visible to the
stewards and both drivers. Nothing is written to ACSM: any penalty is
applied by hand.

A league can decide by vote instead. With `vote`, its `roleId` role (the
league's racers, say) is let into every incident channel as it's opened, to
read, discuss and vote, and mentioned when it is. Unless the role is set to let anyone
mention it, that takes **Mention @everyone, @here, and All Roles** on the bot's
server role; without it the mention shows but notifies nobody. After the
evidence, GridMom posts a Discord poll, "who was at fault?", with each driver
and "Racing incident (neither)", open for `hours` (48 by
default, Discord allows 1 to 768). When it closes, the winner is the decision,
posted and recorded the same way, and the channel is closed. A tie, or a poll
nobody voted in, is handed to the stewards to decide with `/incident decide`,
which also still works at any time before the vote closes, and ends the vote
when it does. The bot needs **Send Polls**, which it gives itself in each
channel and so must hold on its server role. GridMom counts
closed polls every five minutes, so a decision can follow the close by that
much.

```json
"incidents": {
  "categoryId": "1234567890123456789",
  "closedCategoryId": "1234567890123456780",
  "stewardRoleId": "9876543210987654321",
  "vote": { "roleId": "1234567890123456781", "hours": 48 }
}
```

Make an "Incidents" category that only the stewards and the bot can see, and
one for closed incidents the same way. The bot's own role needs, on both,
**View Channel**, **Send Messages**, **Read Message History** and **Attach
Files**: Discord won't let it give a driver a permission it doesn't hold
there itself. It also needs **Manage
Channels** and **Manage Roles** from its server role, not just the category:
a new channel doesn't inherit the category's settings, and locking one means
changing who can post in it, threads included.

Discord allows 50 channels in a category. Decided incidents stay, read-only,
for the record: in the closed category if there is one, else where they were.
Move or delete old ones before it fills; the bot says so when it can't make or
move another.

The bot reads the recordings and the car and track files. In the compose
deployment that's the shared data volume and `CHAMPCTL_AC_ROOT`, as for the
recorder. Set `CHAMPCTL_REPLAY_URL` for the clip's link.

## 14. Optional: choosing next season's cars and tracks

With `discord.season`, `/season` lets the `voterRoleId` role choose next
season. An `adminRoleId` member runs `/season start` with how many cars and
tracks go through and how many days each window lasts, and four phases follow
on their own: cars are nominated, then voted on, then tracks the same.

- **Just one.** Give `cars:0` to choose only tracks, or `tracks:0` for only
  cars.
- **Nominating.** Each voter nominates up to two with `/season nominate`: one
  installed on the server, from the list, or a new one by name with a link to
  the mod. `/season withdraw` takes one back. A Discord poll holds 10, so
  that's the most a window takes.
- **Voting.** When nominations close, GridMom posts a Discord poll in
  `channelId`. Each voter votes for as many as they'd race, or for one if
  `/season start` was given `one_vote`. The counts show as people vote.
  Discord can't limit a poll to a role, so anyone who can see the channel can
  vote in it.
- **The result.** The most-voted go through. A tie at the cut is left to the
  admins, and a window with no more nominees than places needs no vote.

`/season status` says where it is; `/season close` lets an admin end the
current window early. Phases are checked every five minutes, so one can end
that much after its time.

```json
"season": {
  "channelId": "1234567890123456789",
  "adminRoleId": "9876543210987654321",
  "voterRoleId": "1234567890123456781"
}
```

The bot needs **View Channel**, **Send Messages**, **Send Polls** and **Read
Message History** in the channel, and **Mention @everyone, @here, and All Roles** to notify the
voters when a window opens or closes, unless their role is set to let anyone
mention it.

## 15. Optional: keeping the Racers role to who's racing

With `discord.racers`, `serve` looks after the `roleId` role every 15
minutes:

- **Signing up gives it.** Anyone on the entry list of a season running, or
  of the next once it takes sign-ups, is given the role, and the admin channel is told who.
- **Sign-ups opening pings it.** When a championship starts taking sign-ups,
  GridMom pings the role in `channelId` once. Then every three days, until the
  first round starts or registration closes, it names the holders who
  aren't on the entry list yet.
- **Not signing up takes it.** Once a season has finished and the next has
  opened for sign-ups (or started, if it never took any), holders not signed
  up lose the role `graceDays` (default 7) later, counted from whichever
  happened last. A season with a round that's never raced counts as finished
  six weeks after its last race, unless a round is still scheduled. The admin
  channel hears who at least a day before, and again once it's done.

GridMom knows who someone is from their Steam id on the entry list, matched to
their Discord account through `/racer claim`. A racer who claimed in any
season is known in every later one. Someone who never has must run
`/racer claim` once with their entry list name, or they count as not signed
up. The reminders say so too. `/racer claim` keeps to `discord.livery`'s
channels but not its roles, which someone new won't have yet. Seasons already finished when the bot first runs are
left alone.

```json
"racers": {
  "roleId": "1234567890123456781",
  "channelId": "1234567890123456789",
  "graceDays": 7
}
```

It needs `adminChannelId` set, since that's the only warning anyone gets
before the role goes. The bot needs **Manage Roles**, with its own role above this one in the
server's role list, and **Mention @everyone, @here, and All Roles** in
`channelId` unless the role lets anyone mention it. Listing who holds the role
needs the **Server Members Intent**: turn it on under **Bot** in the Developer
Portal.

## 16. Optional: the championship info message

With `discord.info`, GridMom keeps one message about the current championship
in `channelId`, as an embed:

- **The story** is the championship's info text in ACSM, with its first
  heading as the title and its first picture under it. Other pictures and
  videos are left out.
- **The rounds** come from its events: raced ones struck out, the rest with
  qualifying's start in each reader's own time zone.
- **The links** are the sign-up page, then `links` from the profile in order,
  then the carset download once it has liveries in it.

It shows the newest championship that has started racing or is taking
sign-ups, so next season takes over the moment it opens, and it's edited
within 15 minutes of anything it shows changing. An `adminRoleId` member can
refresh it now with `/championship info`. Give that a message's link as
`replace` and GridMom deletes that message once its own is up, which is how
an info message someone posted by hand gets taken over.

`/championship content`, for the same `adminRoleId`, reads Server Manager's
installed cars and tracks again now and says what changed, as the "Re-read
installed cars and tracks" button on champctl web's home screen does. champctl
reads them again every day anyway; this is for a car installed in Server
Manager directly that's wanted before then. The list in use stays until the new
one is in, so pressing it needlessly costs a few seconds of reading.

```json
"info": {
  "channelId": "790738391469654038",
  "adminRoleId": "9876543210987654321",
  "links": [
    { "label": "Live timing", "url": "https://acsm.example.com/live-timing?server=0" },
    { "label": "Twitch", "url": "https://www.twitch.tv/example" }
  ]
}
```

The bot needs **View Channel**, **Send Messages** and **Embed Links** in the
channel, and **Manage Messages** to delete a message it's replacing.

## When it doesn't work

| What you see | What it is |
| --- | --- |
| `Could not register commands in guild …` | The bot was invited without `applications.commands`. Re-invite it with the scope ticked (step 2). |
| `No Discord server. Set discord.guildId …` | `guildId` missing from the profile. `serve` refuses before connecting rather than logging in and having nowhere to publish. |
| `This profile has no discord.livery section …` | Add one. An empty object works but accepts uploads from anyone, anywhere. |
| `No Discord channel. Set discord.announceChannelId …` | `announce` or `standings` has no channel set. Neither borrows `adminChannelId`; add the announcement channel's id (step 3). |
| `No Discord channel <id>. Check …` | The id is wrong, or the bot is not in that server or cannot see that channel. The message names the setting the id came from. |
| `Missing Permissions` from `announce` or `standings` | The announcement channel stops members posting. Give the bot's role Send Messages on that channel (step 2). |
| `/livery` missing in Discord | Registered in a different guild, or the bot is not in this server. Re-run `--register-only` and read the guild id it prints. |
| Uploads accepted, nothing on the server | The drain is not running, or it is on a different `CHAMPCTL_STORE`. Check `champctl-liveries <id> --drain` by hand. |
| Drivers told an admin will apply it, with `autoApply` on | No drain heartbeat in the last 30 minutes. The watcher is not running (step 7). |
| `"…" isn't on the entry list` | The name must match exactly. Check spacing and case against ACSM. |
| Bot answers in one channel but not another | `channelIds` clamp. Empty or absent means anywhere; a list means only those. |

## What the bot cannot do

Worth knowing before you give it a permission it does not need. `champctl-bot`
holds no ACSM credentials on any code path, and `src/bot/` importing anything
from the write path is a failing test rather than a code review note. Everything
it can do to a league is say something in a channel, write a driver's zip to
a local queue, move people between voice channels at quali, give or take
the Racers role, and delete the message the championship info replaces. Applying that queue is a separate process, run by you, holding
credentials you gave it.
