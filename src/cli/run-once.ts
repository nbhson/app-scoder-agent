/** One-shot `scoder "<task>"` mode: run to completion, exit with the result code. */
import process from "node:process";
import { Agent } from "../agent.js";
import type { AgentConfig } from "../config/config.js";
import { pruneSessions } from "../session/session.js";
import { loadImageAttachment, MAX_ATTACHMENTS_PER_MESSAGE } from "../media/attach.js";
import * as ui from "../io/terminal.js";

export async function runOnce(cfg: AgentConfig, task: string, images?: string[]): Promise<number> {
  let urls: string[] | undefined;
  if (images?.length) {
    if (images.length > MAX_ATTACHMENTS_PER_MESSAGE) {
      ui.error(`too many --image flags (max ${MAX_ATTACHMENTS_PER_MESSAGE})`);
      return 2;
    }
    try {
      urls = images.map((p) => loadImageAttachment(p, cfg.workdir).dataUrl);
    } catch (err) {
      ui.error((err as Error).message);
      return 2;
    }
  }
  const agent = new Agent(cfg);
  process.on("SIGINT", () => {
    ui.warn("\nSIGINT received — finishing current tool, then stopping...");
    agent.abort();
  });

  try {
    const result = await agent.run(task, urls);
    const pruned = pruneSessions(cfg.workdir, 7);
    if (pruned > 0) ui.info(`pruned ${pruned} old session(s)`);
    return result.success ? 0 : 1;
  } catch (err) {
    ui.error((err as Error).message);
    return 2;
  } finally {
    agent.dispose();
  }
}

