import { SKILLS_DIR } from "../skills/registry.js";
import type { Config } from "../config.js";
import type { Ledger } from "../ledger.js";
import { errorText, log } from "../log.js";
import type { Chat } from "../telegram.js";
import { socketChecker, socketLauncher } from "./clients.js";
import { socketPublisher } from "../publish/client.js";
import { BuildQueue } from "./queue.js";
import { BuildService, expireBuilds } from "./service.js";
import { TeardownHold } from "./wire.js";

// The build route's setup, kept apart from the bot's: a build setting that is
// wrong, or a ledger that cannot be opened for it, leaves the route off and
// everything else running. Private patches expire whether or not builds are on.
export function setupBuild(config: Config, ledger: Ledger, chat: Chat): { build?: BuildService; stop: () => void } {
  let timer: NodeJS.Timeout | undefined;
  const stop = () => clearInterval(timer);
  try {
    const queue = new BuildQueue(ledger.database);
    const expire = () => {
      try {
        expireBuilds(queue, config.stateDir, Date.now());
      } catch (err) {
        log(`build cleanup failed: ${errorText(err)}`);
      }
    };
    expire();
    timer = setInterval(expire, 60 * 60_000);
    timer.unref();
    const base = config.buildBase ?? "";
    if (config.buildSetting && config.buildSetting !== "on") {
      log("TUBER_BUILD must be on, or not set; the build route stays off");
    } else if (config.build && !/^[0-9a-f]{40}$/.test(base)) {
      log("TUBER_BUILD_BASE must be the 40-character commit of main the offline check's image was made from; the build route stays off");
    } else if (config.build) {
      // Kept in the ledger, so a restart does not forget a service that may still be running.
      const hold = new TeardownHold({ read: () => Number(ledger.setting("build_hold_until") ?? 0), write: (until) => ledger.setSetting("build_hold_until", String(until)) });
      return {
        stop,
        build: new BuildService({
          queue,
          hold,
          launcher: socketLauncher(config.claudeSocket, hold),
          checker: socketChecker(config.buildCheckSocket, 12 * 60_000, hold),
          chat,
          stateDir: config.stateDir,
          skillsDir: SKILLS_DIR,
          base,
          ...publication(config, ledger),
        }),
      };
    }
  } catch (err) {
    log(`build setup failed: ${errorText(err)}`);
  }
  return { stop };
}

// Publication is a second setting on top of the build route, and an unset or mistyped
// one leaves it off: a patch then stays a private file, as it was.
function publication(config: Config, ledger: Ledger): Pick<import("./service.js").BuildDeps, "publish"> {
  if (config.publishSetting === undefined) return {};
  if (config.publishSetting !== "confirm-diff") {
    log("TUBER_PUBLISH must be confirm-diff, or not set; publication stays off");
    return {};
  }
  if (!config.publishPermitKey || config.publishPermitKey.length < 32 || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(config.publishRepo)) {
    log("TUBER_PUBLISH_PERMIT_KEY must be at least 32 characters and TUBER_PUBLISH_REPO owner/name; publication stays off");
    return {};
  }
  // Its own hold, kept in the ledger like the launcher's: one service ending must not clear what another may still occupy.
  const hold = new TeardownHold({ read: () => Number(ledger.setting("publish_hold_until") ?? 0), write: (until) => ledger.setSetting("publish_hold_until", String(until)) });
  return { publish: { client: socketPublisher(config.publishSocket, hold), key: config.publishPermitKey, repo: config.publishRepo, hold } };
}
