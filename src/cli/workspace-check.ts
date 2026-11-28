import os from "node:os";
import { existsSync } from "node:fs";
import { join } from "node:path";

/**
 * U3 (plan/RUN-QUALITY-UPGRADE): run hôm 20261128-135232 khởi động ngay trong
 * $HOME — `list_files` quét cả `Library/Application Scripts`, file mermaid bị
 * vứt ra home, và câu trả lời lấy từ README tutorial cũ. Người dùng không hề
 * biết mình đang ở sai thư mục. Module thuần, test được, chỉ ĐỌC filesystem.
 */

/** Marker thư mục dự án phổ biến — có một cái là coi như workspace thật. */
const PROJECT_MARKERS = [
  ".git",
  "package.json",
  "pyproject.toml",
  "requirements.txt",
  "go.mod",
  "Cargo.toml",
  "pom.xml",
  "build.gradle",
  "composer.json",
  "Gemfile",
  "mix.exs",
  "deno.json",
];

export type WorkspaceLevel = "home" | "no-project" | "ok";

export interface WorkspaceAdvisory {
  level: WorkspaceLevel;
  /** null khi level "ok" — các đường chạy agent chỉ in khi có message. */
  message: string | null;
}

/** Bỏ `/` thừa cuối đường dẫn (resolve() không sinh ra, nhưng --workdir tay thì có). */
function trimTrailingSlash(p: string): string {
  return p.length > 1 ? p.replace(/\/+$/, "") : p;
}

export function workspaceAdvisory(
  workdir: string,
  homedir: string = os.homedir(),
): WorkspaceAdvisory {
  if (trimTrailingSlash(workdir) === trimTrailingSlash(homedir)) {
    return {
      level: "home",
      message:
        "working directory is your HOME folder, not a project — the agent will list personal files and may write outputs here. " +
        "For project work: cd into the project (or use --workdir <path>).",
    };
  }
  const isProject = PROJECT_MARKERS.some((m) => existsSync(join(workdir, m)));
  if (!isProject) {
    return {
      level: "no-project",
      message:
        "no project marker found (.git, package.json, …) — the agent will treat this plain directory as the workspace.",
    };
  }
  return { level: "ok", message: null };
}
