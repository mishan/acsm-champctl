import { zipSync } from "fflate"
import { describe, expect, it } from "vitest"

import { StaticAcsmReader } from "../src/acsm/client.js"
import type { Championship, Entrant } from "../src/acsm/types.js"
import { LIVERY_COMMAND, LIVERY_COMMANDS, RACER_COMMAND } from "../src/bot/commands.js"
import { toSlashCommand } from "../src/bot/discord.js"
import { LiveryRouter, liveryRouterSettings } from "../src/bot/livery-router.js"
import type { SlashCommand } from "../src/bot/transport.js"
import { SqliteFinishedStore } from "../src/bot/finished.js"
import { SqliteClaimStore } from "../src/liveries/claims.js"
import { DEFAULT_LIMITS } from "../src/liveries/pack.js"
import { SqliteSubmissionQueue } from "../src/liveries/queue.js"
import { LIBRARY, SqliteLiveryStore } from "../src/liveries/store.js"
import { SqliteTokenStore } from "../src/liveries/upload-token.js"
import { championship, championshipClass, entryList, raceEvent } from "./support/build.js"
import { dds } from "./support/dds.js"

const CAR = "rss_formula_hybrid_2021"
const CHAMP = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"
const OTHER = "11111111-2222-3333-4444-555555555555"
const AVERY = "111111111111111111"
const GUILD = "999999999999999999"
const LIVERY_CHANNEL = "888888888888888888"
const RACER_ROLE = "666666666666666666"

const bytes = (s: string) => new TextEncoder().encode(s)
const skin = (extra: Record<string, Uint8Array> = {}) =>
  zipSync({ "livery.dds": dds(), "preview.jpg": bytes("jpg"), ...extra })

const person = (over: Partial<Entrant>): Partial<Entrant> => ({ Model: CAR, Skin: "", ...over })

const champ = (over: Partial<Championship> = {}): Championship =>
  championship({
    ID: CHAMP,
    Name: "September 2026",
    Classes: [
      championshipClass({
        Entrants: entryList([person({ Name: "Avery" }), person({ Name: "jordaN" })]),
      }),
    ],
    Events: [raceEvent({})],
    ...over,
  })

const NOW = new Date("2026-09-02T20:00:00.000Z")

const command = (over: Partial<SlashCommand> = {}): SlashCommand => ({
  name: "livery",
  options: {},
  userId: AVERY,
  username: "avery",
  guildId: GUILD,
  channelId: LIVERY_CHANNEL,
  roleIds: [RACER_ROLE],
  ...over,
})

const attachment = (body: Uint8Array, size = body.length) => ({
  filename: "whatever the driver called it.zip",
  size,
  download: async () => body,
})

async function router(over: Record<string, unknown> = {}) {
  const store = ":memory:"
  const claims = await SqliteClaimStore.open(store)
  const queue = await SqliteSubmissionQueue.open(store)
  const tokens = await SqliteTokenStore.open(store)
  const reader = new StaticAcsmReader([champ()])
  return {
    claims,
    queue,
    tokens,
    close: () => {
      tokens.close()
      queue.close()
      claims.close()
    },
    router: new LiveryRouter({
      reader,
      claims,
      queue,
      tokens,
      clamp: {},
      now: () => NOW,
      ...over,
    }),
  }
}

describe("the /livery command definition", () => {
  it("takes an attachment option rather than reading messages", () => {
    // Reading a zip off an ordinary message needs the MessageContent intent,
    // which is privileged and would let this token read every message in every
    // channel it can see. discord.ts asks for no intents at all.
    const upload = LIVERY_COMMAND.options.find((o) => o.name === "upload")
    expect(upload?.options[0]).toMatchObject({ name: "file", type: 11, required: true })
  })

  it("is not offered in DMs, where a role clamp cannot be satisfied", () => {
    expect(LIVERY_COMMAND.dmPermission).toBe(false)
  })

  it("tells a driver the entry list name has to match exactly, where they type it", () => {
    const claim = RACER_COMMAND.options.find((o) => o.name === "claim")
    expect(claim?.options[0]?.description).toMatch(/exactly/)
  })

  it("offers the three subcommands and nothing else", () => {
    // `carset` is here because the upload half alone is not the feature: a
    // livery on the server does nothing for the drivers who cannot see it.
    expect(LIVERY_COMMAND.options.map((o) => o.name).sort()).toEqual([
      "carset",
      "upload",
      "upload-url",
    ])
  })

  it("keeps every name and description within Discord's limits", () => {
    // Discord rejects the whole registration for one over-long description, so
    // the first sign would be a bot that starts and answers nothing.
    for (const sub of LIVERY_COMMANDS.flatMap((c) => c.options)) {
      expect(sub.name).toMatch(/^[a-z-]{1,32}$/)
      expect(sub.description.length).toBeLessThanOrEqual(100)
      for (const option of sub.options) {
        expect(option.name).toMatch(/^[a-z-]{1,32}$/)
        expect(option.description.length).toBeLessThanOrEqual(100)
      }
    }
  })
})

describe("LiveryRouter", () => {
  it("claims, and hands back an announcement for the admin channel", async () => {
    const r = await router()
    const reply = await r.router.handle(
      command({ name: "racer", subcommand: "claim", options: { name: "Avery" } }),
    )
    expect(reply.content).toMatch(/You're claimed as "Avery"/)
    // Carried back rather than posted here, so the router keeps having no way
    // to talk to Discord.
    expect(reply.announcement).toMatch(/claimed the entry list name/)
    r.close()
  })

  it("passes a claim refusal through and announces nothing", async () => {
    const r = await router()
    const reply = await r.router.handle(
      command({ name: "racer", subcommand: "claim", options: { name: "Nobody" } }),
    )
    expect(reply.content).toMatch(/isn't on the entry list/)
    expect(reply.announcement).toBeUndefined()
    r.close()
  })

  it("queues an upload once the driver has claimed", async () => {
    const r = await router()
    await r.router.handle(
      command({ name: "racer", subcommand: "claim", options: { name: "Avery" } }),
    )
    const reply = await r.router.handle(
      command({ subcommand: "upload", attachment: attachment(skin()) }),
    )

    expect(reply.content).toMatch(/2 files for Avery/)
    expect((await r.queue.queued(CHAMP)).map((s) => s.driverName)).toEqual(["Avery"])
    r.close()
  })

  it("sends an unclaimed driver to /racer claim", async () => {
    const r = await router()
    const reply = await r.router.handle(
      command({ subcommand: "upload", attachment: attachment(skin()) }),
    )
    expect(reply.content).toMatch(/\/racer claim/)
    r.close()
  })

  const STEAM = "76561198000000001"
  it.each([
    [
      "takes the upload of a racer who claimed their Steam id last season, and tells the admins",
      [["Avery", STEAM]],
      undefined,
      /2 files for Avery/,
      /claimed the entry list name \*\*Avery\*\*/,
    ],
    [
      "still tells the admins when the sign-up's handle can't be read",
      [["Avery", STEAM]],
      "no hint",
      /2 files for Avery/,
      /claimed the entry list name \*\*Avery\*\*/,
    ],
    [
      "still sends them to /racer claim when someone holds that name",
      [["Avery", STEAM]],
      "222222222222222222",
      /\/racer claim/,
      undefined,
    ],
    [
      "sends them to /racer claim when two entrants carry their Steam id",
      [
        ["Avery", STEAM],
        ["Avery 2", STEAM],
      ],
      undefined,
      /\/racer claim/,
      undefined,
    ],
    [
      "sends them to /racer claim when another entrant has their name",
      [
        ["Avery", "76561198000000002"],
        ["Avery", STEAM],
      ],
      undefined,
      /\/racer claim/,
      undefined,
    ],
  ])("%s", async (_, entrants, other, expected, announced) => {
    const roster = (rows: string[][]) => [
      championshipClass({
        Entrants: entryList(rows.map(([Name = "", GUID = ""]) => person({ Name, GUID }))),
      }),
    ]
    const r = await router({
      reader: new StaticAcsmReader([champ({ Classes: roster(entrants) })]),
    })
    await r.claims.claim(
      OTHER,
      champ({ ID: OTHER, Classes: roster([["avery", STEAM]]) }),
      "avery",
      AVERY,
    )
    if (other === "no hint") r.claims.handleHint = async () => Promise.reject(new Error("locked"))
    else if (other)
      await r.claims.claim(CHAMP, champ({ Classes: roster(entrants) }), "Avery", other)
    const reply = await r.router.handle(
      command({ subcommand: "upload", attachment: attachment(skin()) }),
    )
    expect(reply.content).toMatch(expected)
    if (announced) expect(reply.announcement).toMatch(announced)
    else expect(reply.announcement).toBeUndefined()
    r.close()
  })

  /**
   * Checked against the size Discord reported, before fetching anything.
   * Downloading first and then refusing would spend the bandwidth to learn what
   * the payload already said.
   */
  it("refuses an oversized attachment without downloading it", async () => {
    const r = await router()
    await r.router.handle(
      command({ name: "racer", subcommand: "claim", options: { name: "Avery" } }),
    )

    let downloaded = false
    const reply = await r.router.handle(
      command({
        subcommand: "upload",
        attachment: {
          filename: "huge.zip",
          size: DEFAULT_LIMITS.maxTotalBytes + 1,
          download: async () => {
            downloaded = true
            return skin()
          },
        },
      }),
    )

    expect(downloaded).toBe(false)
    expect(reply.content).toMatch(/upload-url/)
    r.close()
  })

  it("says what to attach when the option is missing", async () => {
    const r = await router()
    const reply = await r.router.handle(command({ subcommand: "upload" }))
    expect(reply.content).toMatch(/needs a zip attached/)
    r.close()
  })

  it("holds claims to the livery channel but not its role, which someone new doesn't have yet", async () => {
    const r = await router({ clamp: { channelIds: [LIVERY_CHANNEL], roleIds: [RACER_ROLE] } })
    const claim = (channelId: string) =>
      r.router.handle(
        command({
          name: "racer",
          subcommand: "claim",
          options: { name: "Avery" },
          channelId,
          roleIds: [],
        }),
      )
    expect(
      (await r.router.handle(command({ subcommand: "upload-url", roleIds: [] }))).content,
    ).toMatch(/limited to a role/)
    expect((await claim("777777777777777777")).content).toMatch(/Not here/)
    expect((await claim(LIVERY_CHANNEL)).content).toMatch(/claimed as "Avery"/)
    r.close()
  })

  it("hands out an upload link when the league has one", async () => {
    const r = await router({ uploadBaseUrl: "https://liveries.example.com" })
    await r.router.handle(
      command({ name: "racer", subcommand: "claim", options: { name: "Avery" } }),
    )
    const reply = await r.router.handle(command({ subcommand: "upload-url" }))
    expect(reply.content).toMatch(/https:\/\/liveries\.example\.com\/u\//)
    r.close()
  })

  it("says so when the league has no upload server", async () => {
    const r = await router()
    await r.router.handle(
      command({ name: "racer", subcommand: "claim", options: { name: "Avery" } }),
    )
    const reply = await r.router.handle(command({ subcommand: "upload-url" }))
    expect(reply.content).toMatch(/hasn't set up upload links/)
    r.close()
  })

  it("does not pretend to know a command it wasn't given", async () => {
    const r = await router()
    expect((await r.router.handle(command({ name: "stats" }))).content).toMatch(/don't know/)
    expect((await r.router.handle(command({ subcommand: "delete" }))).content).toMatch(/don't know/)
    r.close()
  })

  /**
   * The promise `autoApply` makes is about a different process — the drain,
   * which holds the credentials this one must never have. Without the heartbeat
   * an operator who set the flag and never started the watcher would have every
   * driver told "shortly" for ever.
   */
  it("does not promise self-serve when no drain has run", async () => {
    const r = await router({ autoApply: true })
    await r.router.handle(
      command({ name: "racer", subcommand: "claim", options: { name: "Avery" } }),
    )
    const reply = await r.router.handle(
      command({ subcommand: "upload", attachment: attachment(skin()) }),
    )
    expect(reply.content).toMatch(/queued for an admin/)
    r.close()
  })

  it("promises self-serve once the watcher has been seen", async () => {
    const r = await router({ autoApply: true })
    await r.queue.recordDrainRun(CHAMP, NOW)
    await r.router.handle(
      command({ name: "racer", subcommand: "claim", options: { name: "Avery" } }),
    )
    const reply = await r.router.handle(
      command({ subcommand: "upload", attachment: attachment(skin()) }),
    )
    expect(reply.content).toMatch(/go on the server shortly/)
    r.close()
  })
})

/**
 * Which championship an upload is for (docs/discord-livery-upload.md §7).
 *
 * Refuses ambiguity rather than picking. Quietly choosing one of two running
 * series puts a livery on the wrong car — a failure nobody looks for, because
 * the upload succeeded.
 */
describe("choosing the championship", () => {
  it("passes over a pin on a finished season, queueing for the one running", async () => {
    const told: (string | undefined)[] = []
    const last = champ({
      ID: OTHER,
      Name: "August 2026",
      Events: [
        raceEvent({
          StartedTime: "2026-08-05T19:00:00-07:00",
          CompletedTime: "2026-08-05T21:00:00-07:00",
        }),
      ],
    })
    const r = await router({
      reader: new StaticAcsmReader([last, champ()]),
      championshipId: OTHER,
      stalePin: (pinned: Championship) => told.push(pinned.Name),
    })
    await r.router.handle(
      command({ name: "racer", subcommand: "claim", options: { name: "Avery" } }),
    )
    await r.router.handle(command({ subcommand: "upload", attachment: attachment(skin()) }))
    expect((await r.queue.queued(CHAMP)).map((s) => s.driverName)).toEqual(["Avery"])
    expect(await r.queue.queued(OTHER)).toEqual([])
    expect(told).toEqual(["August 2026"])
    r.close()
  })

  const twoRunning = () => [champ(), champ({ ID: OTHER, Name: "GT3 Series" })]

  it("uses the only one that still has racing to come", async () => {
    const claims = await SqliteClaimStore.open(":memory:")
    const queue = await SqliteSubmissionQueue.open(":memory:")
    const tokens = await SqliteTokenStore.open(":memory:")
    const r = new LiveryRouter({
      reader: new StaticAcsmReader([champ()]),
      claims,
      queue,
      tokens,
      clamp: {},
      now: () => NOW,
    })
    expect(
      (await r.handle(command({ name: "racer", subcommand: "claim", options: { name: "Avery" } })))
        .content,
    ).toMatch(/claimed as "Avery"/)
    tokens.close()
    queue.close()
    claims.close()
  })

  it("refuses to guess between two running championships", async () => {
    const claims = await SqliteClaimStore.open(":memory:")
    const queue = await SqliteSubmissionQueue.open(":memory:")
    const tokens = await SqliteTokenStore.open(":memory:")
    const r = new LiveryRouter({
      reader: new StaticAcsmReader(twoRunning()),
      claims,
      queue,
      tokens,
      clamp: {},
      now: () => NOW,
    })
    const reply = await r.handle(command({ subcommand: "upload-url" }))
    expect(reply.content).toMatch(/2 championships running/)
    expect(reply.content).toMatch(/September 2026, GT3 Series/)
    expect(reply.content).toMatch(/championshipId/)
    tokens.close()
    queue.close()
    claims.close()
  })

  it.each([[undefined], [CHAMP]])(
    "claims on the one running championship with that name on its entry list, pinned to %s",
    async (pinned) => {
      const claims = await SqliteClaimStore.open(":memory:")
      const queue = await SqliteSubmissionQueue.open(":memory:")
      const tokens = await SqliteTokenStore.open(":memory:")
      const next = champ({
        ID: OTHER,
        Name: "October 2026",
        Classes: [
          championshipClass({
            Entrants: entryList([person({ Name: "Newcomer", GUID: "76561198000000001" })]),
          }),
        ],
      })
      const r = new LiveryRouter({
        reader: new StaticAcsmReader([champ(), next]),
        claims,
        queue,
        tokens,
        clamp: {},
        ...(pinned ? { championshipId: pinned } : {}),
        now: () => NOW,
      })
      const reply = await r.handle(
        command({ name: "racer", subcommand: "claim", options: { name: "Newcomer" } }),
      )
      expect(reply.content).toMatch(/claimed as "Newcomer"/)
      expect((await claims.forDiscordUser(OTHER, AVERY))?.entrantName).toBe("Newcomer")
      expect(await claims.guidsByUser()).toEqual(new Map([[AVERY, new Set(["76561198000000001"])]]))
      tokens.close()
      queue.close()
      claims.close()
    },
  )

  it("reads a championship it has found finished only once, across claims", async () => {
    const claims = await SqliteClaimStore.open(":memory:")
    const queue = await SqliteSubmissionQueue.open(":memory:")
    const tokens = await SqliteTokenStore.open(":memory:")
    const finished = await SqliteFinishedStore.open(":memory:")
    const done = champ({
      ID: OTHER,
      Name: "August 2026",
      Events: [
        raceEvent({
          StartedTime: "2026-08-05T19:00:00-07:00",
          CompletedTime: "2026-08-05T21:00:00-07:00",
        }),
      ],
    })
    const reader = new StaticAcsmReader([champ(), done])
    const exported: string[] = []
    const read = reader.exportChampionship.bind(reader)
    reader.exportChampionship = async (id) => {
      exported.push(id)
      return read(id)
    }
    const r = new LiveryRouter({
      reader,
      claims,
      queue,
      tokens,
      clamp: {},
      finished: finished.for("livery"),
      now: () => NOW,
    })
    const claim = command({ name: "racer", subcommand: "claim", options: { name: "Avery" } })
    expect((await r.handle(claim)).content).toMatch(/claimed as "Avery"/)
    expect((await r.handle(claim)).content).toMatch(/claimed as "Avery"/)
    expect(exported.filter((id) => id === OTHER)).toHaveLength(1)
    finished.close()
    tokens.close()
    queue.close()
    claims.close()
  })

  it("claims on every running championship with the name, whichever is pinned", async () => {
    const claims = await SqliteClaimStore.open(":memory:")
    const queue = await SqliteSubmissionQueue.open(":memory:")
    const tokens = await SqliteTokenStore.open(":memory:")
    const r = new LiveryRouter({
      reader: new StaticAcsmReader(twoRunning()),
      claims,
      queue,
      tokens,
      clamp: {},
      championshipId: CHAMP,
      now: () => NOW,
    })
    expect(
      (await r.handle(command({ name: "racer", subcommand: "claim", options: { name: "Avery" } })))
        .content,
    ).toMatch(/claimed as "Avery"/)
    expect((await claims.forDiscordUser(CHAMP, AVERY))?.championshipId).toBe(CHAMP)
    expect((await claims.forDiscordUser(OTHER, AVERY))?.championshipId).toBe(OTHER)
    tokens.close()
    queue.close()
    claims.close()
  })

  it("says both when a claim is made on one championship and refused on the other", async () => {
    const claims = await SqliteClaimStore.open(":memory:")
    const queue = await SqliteSubmissionQueue.open(":memory:")
    const tokens = await SqliteTokenStore.open(":memory:")
    const [september, gt3] = twoRunning()
    await claims.claim(CHAMP, september as Championship, "Avery", "222222222222222222")
    const r = new LiveryRouter({
      reader: new StaticAcsmReader([september as Championship, gt3 as Championship]),
      claims,
      queue,
      tokens,
      clamp: {},
      now: () => NOW,
    })
    const reply = await r.handle(
      command({ name: "racer", subcommand: "claim", options: { name: "Avery" } }),
    )
    expect(reply.content).toMatch(/already been claimed/)
    expect(reply.content).toMatch(/claimed as "Avery"/)
    expect(reply.announcement).toMatch(/claimed the entry list name/)
    tokens.close()
    queue.close()
    claims.close()
  })

  it("suggests the near misses on each running championship for a name on neither", async () => {
    const claims = await SqliteClaimStore.open(":memory:")
    const queue = await SqliteSubmissionQueue.open(":memory:")
    const tokens = await SqliteTokenStore.open(":memory:")
    const r = new LiveryRouter({
      reader: new StaticAcsmReader(twoRunning()),
      claims,
      queue,
      tokens,
      clamp: {},
      now: () => NOW,
    })
    const reply = await r.handle(
      command({ name: "racer", subcommand: "claim", options: { name: "avery" } }),
    )
    expect(reply.content).toMatch(/September 2026[\s\S]*"Avery"[\s\S]*GT3 Series/)
    tokens.close()
    queue.close()
    claims.close()
  })

  it("says there is no championship to use when nothing is running", async () => {
    const claims = await SqliteClaimStore.open(":memory:")
    const queue = await SqliteSubmissionQueue.open(":memory:")
    const tokens = await SqliteTokenStore.open(":memory:")
    const r = new LiveryRouter({
      reader: new StaticAcsmReader([]),
      claims,
      queue,
      tokens,
      clamp: {},
      now: () => NOW,
    })
    expect(
      (await r.handle(command({ name: "racer", subcommand: "claim", options: { name: "Avery" } })))
        .content,
    ).toMatch(/no championship with racing still to come/)
    tokens.close()
    queue.close()
    claims.close()
  })
})

/**
 * The one boundary that touches `discord.js`.
 *
 * Past `toSlashCommand` it is ids, strings and a thunk, which is what lets
 * everything above be tested without a gateway. The adapter itself is worth
 * pinning because its mistakes are silent: a clamp reading no roles refuses
 * everyone, and a missing subcommand answers nobody.
 */
describe("toSlashCommand", () => {
  const interaction = (over: Record<string, unknown> = {}) =>
    ({
      commandName: "livery",
      options: {
        data: [{ name: "claim", options: [{ name: "name", value: "Avery" }] }],
        getSubcommand: () => "claim",
        getAttachment: () => null,
      },
      user: { id: AVERY, username: "avery" },
      guildId: GUILD,
      channelId: LIVERY_CHANNEL,
      // A GuildMember as discord.js builds one: the payload's ids in `_roles`,
      // and a role cache that is empty because the bot never receives the
      // guild's roles. Reading the cache was the bug; the real interaction in
      // bot-gateway.test.ts is what pins it.
      member: { _roles: [RACER_ROLE], roles: { cache: new Map() } },
      inCachedGuild: () => true,
      ...over,
    }) as unknown as Parameters<typeof toSlashCommand>[0]

  it("reads the subcommand and its string options", () => {
    expect(toSlashCommand(interaction())).toMatchObject({
      name: "livery",
      subcommand: "claim",
      options: { name: "Avery" },
      userId: AVERY,
      username: "avery",
    })
  })

  it("takes roles from the payload, so no privileged intent is needed", () => {
    expect(toSlashCommand(interaction()).roleIds).toEqual([RACER_ROLE])
  })

  it("has no guild and no roles in a DM, which is what the clamp checks", () => {
    const dm = toSlashCommand(
      interaction({ guildId: null, member: null, inCachedGuild: () => false }),
    )
    expect(dm.guildId).toBeUndefined()
    expect(dm.roleIds).toEqual([])
  })

  it("carries the attachment's size without fetching it", async () => {
    let fetched = false
    const withFile = interaction({
      options: {
        data: [{ name: "upload", options: [] }],
        getSubcommand: () => "upload",
        getAttachment: () => {
          fetched = true
          return { name: "livery.zip", size: 1234, url: "https://cdn.example/x.zip" }
        },
      },
    })
    const command = toSlashCommand(withFile)
    expect(command.attachment).toMatchObject({ filename: "livery.zip", size: 1234 })
    // `getAttachment` ran, but nothing was downloaded — that waits for the
    // router to decide the size is acceptable.
    expect(fetched).toBe(true)
  })

  it("has no attachment when the option wasn't given", () => {
    expect(toSlashCommand(interaction()).attachment).toBeUndefined()
  })

  it("omits the subcommand rather than inventing one", () => {
    const bare = toSlashCommand(
      interaction({
        options: { data: [], getSubcommand: () => null, getAttachment: () => null },
      }),
    )
    expect(bare.subcommand).toBeUndefined()
  })
})

/**
 * `/livery carset` — the half of the feature the uploader does not benefit from.
 *
 * A livery on the server does nothing for the twenty-nine people who cannot see
 * it, and the pack of everyone's is by construction larger than any single
 * upload — so it has to be a link, for the same reason `/livery upload-url`
 * exists, only more so.
 */
describe("/livery carset", () => {
  it("gives a link, and says the link is worth pinning", async () => {
    const r = await router({ uploadBaseUrl: "https://liveries.example.com", store: undefined })
    const liveries = await SqliteLiveryStore.open(":memory:")
    // One from an earlier collection, so the two links count differently.
    await liveries.record(
      LIBRARY,
      [
        {
          carModel: CAR,
          driverName: "Collected",
          skinFolder: "Collected",
          files: [{ name: "livery.dds", bytes: bytes("d") }],
          totalBytes: 1,
        },
      ],
      NOW,
      "import",
    )
    await liveries.record(
      CHAMP,
      [
        {
          carModel: CAR,
          driverName: "Avery",
          skinFolder: "Avery",
          files: [{ name: "livery.dds", bytes: bytes("d") }],
          totalBytes: 1,
        },
      ],
      NOW,
      "discord",
    )
    const withStore = new LiveryRouter({
      reader: new StaticAcsmReader([champ()]),
      claims: r.claims,
      queue: r.queue,
      tokens: r.tokens,
      store: liveries,
      clamp: {},
      uploadBaseUrl: "https://liveries.example.com",
      now: () => NOW,
    })

    const reply = await withStore.handle(command({ subcommand: "carset" }))
    expect(reply.content).toMatch(/https:\/\/liveries\.example\.com\/c\//)
    expect(reply.content).toMatch(/Liveries for September 2026/)
    expect(reply.content).toMatch(
      /cars \(2 liveries\): https:\/\/liveries\.example\.com\/c\/[\w-]+\n/,
    )
    expect(reply.content).toMatch(/uploaded this season \(1 livery\): \S+\/c\/[\w-]+\/season /)
    expect(reply.content).toMatch(/worth pinning/)
    liveries.close()
    r.close()
  })

  it("takes in the library's skins for the cars it races, before anyone has uploaded", async () => {
    const r = await router()
    const liveries = await SqliteLiveryStore.open(":memory:")
    await liveries.record(
      LIBRARY,
      [
        {
          carModel: CAR,
          driverName: "Collected",
          skinFolder: "Collected",
          files: [{ name: "livery.dds", bytes: bytes("d") }],
          totalBytes: 1,
        },
      ],
      NOW,
      "import",
    )
    const withStore = new LiveryRouter({
      reader: new StaticAcsmReader([champ()]),
      claims: r.claims,
      queue: r.queue,
      tokens: r.tokens,
      store: liveries,
      clamp: {},
      uploadBaseUrl: "https://liveries.example.com",
      now: () => NOW,
    })
    const reply = (await withStore.handle(command({ subcommand: "carset" }))).content
    expect(reply).toMatch(/this season's cars \(1 livery\)/)
    // Nothing uploaded this season, so no second link, and nothing about one.
    expect(reply).not.toMatch(/\/season|all you need/)
    liveries.close()
    r.close()
  })

  it("says there is nothing to send before anything has been applied", async () => {
    const r = await router()
    const liveries = await SqliteLiveryStore.open(":memory:")
    const withStore = new LiveryRouter({
      reader: new StaticAcsmReader([champ()]),
      claims: r.claims,
      queue: r.queue,
      tokens: r.tokens,
      store: liveries,
      clamp: {},
      uploadBaseUrl: "https://liveries.example.com",
      now: () => NOW,
    })
    expect((await withStore.handle(command({ subcommand: "carset" }))).content).toMatch(
      /nothing in the carset/,
    )
    liveries.close()
    r.close()
  })

  it("says so when the league has nowhere to serve it from", async () => {
    const r = await router()
    const liveries = await SqliteLiveryStore.open(":memory:")
    const withStore = new LiveryRouter({
      reader: new StaticAcsmReader([champ()]),
      claims: r.claims,
      queue: r.queue,
      tokens: r.tokens,
      store: liveries,
      clamp: {},
      now: () => NOW,
    })
    expect((await withStore.handle(command({ subcommand: "carset" }))).content).toMatch(
      /handing it out some other way/,
    )
    liveries.close()
    r.close()
  })

  it("is one of the registered subcommands, or nobody can find it", () => {
    expect(LIVERY_COMMAND.options.map((o) => o.name)).toContain("carset")
  })
})

describe("liveryRouterSettings", () => {
  // The router's own tests build it directly, so nothing saw that serve() was
  // dropping championshipId on the floor — and the refusal it exists to answer
  // tells the admin, by name, to set exactly that key. A league running a
  // second series had no working /livery commands and no way to get any.
  it("carries the pinned championship through from the profile", () => {
    expect(liveryRouterSettings({ championshipId: CHAMP })).toMatchObject({
      championshipId: CHAMP,
    })
  })

  it("carries the clamp, the dial and the upload URL", () => {
    expect(
      liveryRouterSettings({
        channelIds: ["111111111111111111"],
        roleIds: ["222222222222222222"],
        autoApply: true,
        uploadBaseUrl: "https://liveries.example",
      }),
    ).toEqual({
      clamp: { channelIds: ["111111111111111111"], roleIds: ["222222222222222222"] },
      autoApply: true,
      uploadBaseUrl: "https://liveries.example",
    })
  })

  it("leaves everything absent when the block is empty", () => {
    // An empty clamp is unrestricted, and absent autoApply is off. Neither may
    // turn into `undefined` keys that read as configured-and-empty.
    expect(liveryRouterSettings({})).toEqual({ clamp: {} })
  })
})
