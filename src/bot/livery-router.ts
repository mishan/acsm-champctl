/**
 * Routing `/livery` to the handlers (docs/discord-livery-upload.md §3, §7).
 *
 * Between `discord.ts`, which knows about gateways and attachments, and
 * `livery.ts`, which knows about clamps and zips. Nothing here imports
 * `discord.js`, so every dispatch, every refusal and every reply is testable by
 * calling a function with a plain object.
 *
 * It reads a championship through Public Access, which needs no login, and
 * writes only to the local queue. The credential split is unchanged: this side
 * still cannot send anything to the game server.
 */

import type { AcsmReader } from "../acsm/client.js"
import type { Championship } from "../acsm/types.js"
import { autoApplyPromised } from "../liveries/accept.js"
import { claimAnnouncement, type DriverClaim, type SqliteClaimStore } from "../liveries/claims.js"
import type { SqliteSubmissionQueue } from "../liveries/queue.js"
import type { SqliteTokenStore } from "../liveries/upload-token.js"
import { maxSubmissionBytes } from "../liveries/pack.js"
import type { SqliteLiveryStore } from "../liveries/store.js"
import type { LiveryUploadSettings } from "../profile/types.js"
import type { FinishedChampionships } from "./finished.js"
import {
  DEFAULT_UPLOAD_LIMITS,
  handleCarsetLink,
  handleClaim,
  handleUpload,
  handleUploadUrl,
} from "./livery.js"
import type { LiveryClamp, UploadContext, UploadLimits } from "./livery.js"
import {
  type CurrentOptions,
  currentChampionship,
  type Problem,
  type Running,
  running,
} from "./current.js"
import { racedCars } from "../liveries/coverage.js"
import { rosterOf } from "../liveries/plan.js"
import type { CommandReply, CommandRouter, SlashCommand } from "./transport.js"

export interface LiveryRouterOptions {
  reader: AcsmReader
  claims: SqliteClaimStore
  queue: SqliteSubmissionQueue
  tokens: SqliteTokenStore
  /** Applied liveries, for the carset link. Absent means /livery carset says so. */
  store?: SqliteLiveryStore
  clamp: LiveryClamp
  /** From the profile. Only ever a promise about the drain; see `autoApplyPromised`. */
  autoApply?: boolean
  uploadBaseUrl?: string
  /** Pins the championship, for a league running two series at once, until it finishes. */
  championshipId?: string
  stalePin?: CurrentOptions["stalePin"]
  limits?: UploadLimits
  now?: () => Date
  /** Championships already found finished, which a claim needn't read again. */
  finished?: FinishedChampionships
}

/** Everything the router takes from the profile, and nothing it takes from the process. */
export type LiveryRouterSettings = Pick<
  LiveryRouterOptions,
  "clamp" | "autoApply" | "uploadBaseUrl" | "championshipId"
>

/**
 * Turns the profile's `discord.livery` block into router options.
 *
 * Pulled out of `serve()` so it can be tested. It was four spread expressions
 * inline there, and one of them — `championshipId` — was simply missing, which
 * no test could see because the router's own tests construct it directly. The
 * cost of that was a league running two series being told by the bot to set a
 * key that did nothing.
 */
export function liveryRouterSettings(livery: LiveryUploadSettings): LiveryRouterSettings {
  return {
    clamp: {
      ...(livery.channelIds ? { channelIds: livery.channelIds } : {}),
      ...(livery.roleIds ? { roleIds: livery.roleIds } : {}),
    },
    ...(livery.autoApply !== undefined ? { autoApply: livery.autoApply } : {}),
    ...(livery.uploadBaseUrl ? { uploadBaseUrl: livery.uploadBaseUrl } : {}),
    ...(livery.championshipId ? { championshipId: livery.championshipId } : {}),
  }
}

export class LiveryRouter implements CommandRouter {
  readonly #options: LiveryRouterOptions

  constructor(options: LiveryRouterOptions) {
    this.#options = options
  }

  async handle(command: SlashCommand): Promise<CommandReply> {
    const claiming = command.name === "racer" && command.subcommand === "claim"
    if (command.name !== "livery" && !claiming) {
      return { content: `I don't know the command /${command.name}.` }
    }

    const now = (this.#options.now ?? (() => new Date()))()
    const context: UploadContext = {
      discordUserId: command.userId,
      discordHandle: command.username,
      ...(command.guildId ? { guildId: command.guildId } : {}),
      channelId: command.channelId,
      roleIds: command.roleIds,
    }

    if (claiming) {
      const name = command.options["name"] ?? ""
      const targets = await this.#claimTargets(name)
      if ("problem" in targets) return { content: targets.problem }
      const results = []
      for (const { championship, championshipId } of targets) {
        // Not clamped to the livery role: someone new claims to be given the
        // Racers role, so they won't have it yet.
        const clamp = this.#options.clamp.channelIds
          ? { channelIds: this.#options.clamp.channelIds }
          : {}
        results.push(
          await handleClaim(
            { context, clamp, championship, championshipId, entrantName: name },
            this.#options.claims,
            now,
          ),
        )
      }
      // The announcement rides back rather than being posted here, so this
      // module keeps having no way to talk to Discord. It goes out even when
      // another championship refused, since the claims that stood are made.
      const announcement = results.find((r) => r.ok)?.announcement
      return {
        content: [...new Set(results.map((r) => r.reply))].join("\n\n"),
        ...(announcement ? { announcement } : {}),
      }
    }

    const resolved = await this.#championship()
    if ("problem" in resolved) return { content: resolved.problem }
    const { championship, championshipId } = resolved

    switch (command.subcommand) {
      case "upload": {
        const attachment = command.attachment
        if (!attachment) {
          return { content: `That needs a zip attached — use the \`file\` option.` }
        }
        const limits = this.#options.limits ?? DEFAULT_UPLOAD_LIMITS

        // Checked against the size Discord reported, before fetching anything.
        // Downloading first and then refusing would spend the bandwidth to
        // learn what the payload already said.
        // One skin's worth, not the whole-pack zip-bomb ceiling. maxTotalBytes
        // is a gigabyte, which is above anything Discord will carry, so this
        // gate never fired and the bot buffered whatever arrived.
        const ceiling = maxSubmissionBytes(limits.pack)
        if (attachment.size > ceiling) {
          return {
            content:
              `That's ${mb(attachment.size)}, and champctl won't take more than ` +
              `${mb(ceiling)} in one go. If it's genuinely that big, ` +
              `\`/livery upload-url\` gives you a link instead.`,
          }
        }

        const { claim, announcement } = await this.#claim(
          championshipId,
          championship,
          command,
          now,
        )
        const result = await handleUpload({
          context,
          clamp: this.#options.clamp,
          championship,
          championshipId,
          claim,
          download: () => attachment.download(),
          queue: this.#options.queue,
          now,
          limits,
          autoApply: autoApplyPromised(
            this.#options.autoApply ?? false,
            await this.#options.queue.lastDrainRun(championshipId),
            now,
          ),
        })
        return { content: result.reply, ...(announcement ? { announcement } : {}) }
      }

      case "carset": {
        if (!this.#options.store) {
          return { content: `I can't reach the record of what's been applied — tell an admin.` }
        }
        const result = await handleCarsetLink(
          {
            context,
            clamp: this.#options.clamp,
            championshipId,
            ...(championship.Name ? { championshipName: championship.Name } : {}),
            cars: racedCars(championship),
            ...(this.#options.uploadBaseUrl ? { uploadBaseUrl: this.#options.uploadBaseUrl } : {}),
          },
          this.#options.store,
          now,
        )
        return { content: result.reply }
      }

      case "upload-url": {
        const { claim, announcement } = await this.#claim(
          championshipId,
          championship,
          command,
          now,
        )
        const result = await handleUploadUrl(
          {
            context,
            clamp: this.#options.clamp,
            championship,
            championshipId,
            claim,
            ...(this.#options.uploadBaseUrl ? { uploadBaseUrl: this.#options.uploadBaseUrl } : {}),
          },
          this.#options.tokens,
          now,
        )
        return { content: result.reply, ...(announcement ? { announcement } : {}) }
      }

      default:
        return { content: `I don't know \`/livery ${command.subcommand ?? ""}\`.` }
    }
  }

  /**
   * This account's claim, carried forward from an earlier championship if it
   * has none here. A claim made that way owes the admins the same announcement
   * `/racer claim` sends, whether or not the upload then goes through.
   */
  async #claim(
    championshipId: string,
    championship: Championship,
    command: SlashCommand,
    now: Date,
  ): Promise<{ claim?: DriverClaim; announcement?: string }> {
    const claims = this.#options.claims
    const had = await claims.forDiscordUser(championshipId, command.userId)
    if (had) return { claim: had }
    const claim = await claims.carriedForward(championshipId, championship, command.userId, {
      discordHandle: command.username,
      at: now,
    })
    if (!claim) return {}
    // The claim is saved by now, so a failed hint mustn't cost its announcement.
    const hint = await claims.handleHint(claim.entrantName).catch(() => undefined)
    return { claim, announcement: claimAnnouncement(claim, hint ? { hint } : {}) }
  }

  /** Which championship this upload is for (docs/discord-livery-upload.md §7). */
  #championship(read?: Running[] | Problem): Promise<Running | Problem> {
    return currentChampionship(
      {
        reader: this.#options.reader,
        ...(this.#options.championshipId ? { pinned: this.#options.championshipId } : {}),
        ...(this.#options.finished ? { finished: this.#options.finished } : {}),
        ...(this.#options.stalePin ? { stalePin: this.#options.stalePin } : {}),
      },
      read,
    )
  }

  /**
   * Every running championship with this name on its entry list, pinned or
   * not: a racer on this season's and next season's is claimed on both, and
   * one signed up for next season can claim while this one races. With none,
   * every running one, so each refusal can suggest the names it nearly matched.
   */
  async #claimTargets(name: string): Promise<Running[] | Problem> {
    const live = await this.#live()
    const wanted = name.trim().normalize("NFC")
    const named =
      "problem" in live
        ? []
        : live.filter((l) => rosterOf(l.championship).some((r) => r.name === wanted))
    if (named.length > 0) return named
    if (!("problem" in live) && live.length > 1) return live
    const fallback = await this.#championship(live)
    return "problem" in fallback ? fallback : [fallback]
  }

  #live(): Promise<Running[] | Problem> {
    return running(this.#options.reader, this.#options.finished)
  }
}

function mb(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}
