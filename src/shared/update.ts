/**
 * 版本更新检查
 *
 * 只做两件事：问 GitHub 最新 release 是哪个版本、把结果缓存起来。
 * 真正的下载交给浏览器（安装包仍由用户自己点），这样不需要在应用里
 * 存签名私钥，也不会在后台偷偷装东西。
 */
export interface UpdateInfo {
  /** 最新版本号，不带 v，例如 0.2.13 */
  latest: string;
  /** release 页面地址 */
  url: string;
  /** release 说明（可能为空） */
  notes: string;
  /** 发布时间（ISO 字符串，可能为空） */
  publishedAt: string;
}

export type UpdateStatus =
  | { state: "latest"; checkedAt: number }
  | { state: "available"; info: UpdateInfo; checkedAt: number }
  | { state: "error"; message: string };

const REPO = "star620/XiaoMengMEMO";
const API = `https://api.github.com/repos/${REPO}`;
const CACHE_KEY = "xm.update-check.v1";
const CACHE_MS = 6 * 60 * 60 * 1000;
const CURRENT = (__APP_VERSION__ || "0.0.0").replace(/^v/i, "").trim();

interface CacheEntry extends UpdateInfo {
  checkedAt: number;
}

/** 只认 x.y.z，预发布后缀按正式版比较（避免 0.2.13-beta 被当成比 0.2.13 新） */
function parts(version: string): number[] {
  const clean = version.replace(/^v/i, "").split(/[-+]/)[0];
  const nums = clean.split(".").map((part) => Number.parseInt(part, 10));
  return [nums[0] || 0, nums[1] || 0, nums[2] || 0];
}

export function isNewerVersion(latest: string, current: string): boolean {
  const a = parts(latest);
  const b = parts(current);
  for (let i = 0; i < 3; i += 1) {
    if (a[i] > b[i]) return true;
    if (a[i] < b[i]) return false;
  }
  return false;
}

function readCache(): CacheEntry | null {
  try {
    const raw = window.localStorage.getItem(CACHE_KEY);
    if (!raw) return null;
    const value = JSON.parse(raw) as Partial<CacheEntry>;
    if (!value || typeof value.latest !== "string" || typeof value.checkedAt !== "number") {
      return null;
    }
    if (!value.latest.trim()) return null;
    return {
      latest: value.latest.trim(),
      url: typeof value.url === "string" ? value.url : "",
      notes: typeof value.notes === "string" ? value.notes : "",
      publishedAt: typeof value.publishedAt === "string" ? value.publishedAt : "",
      checkedAt: value.checkedAt,
    };
  } catch {
    return null;
  }
}

function writeCache(info: UpdateInfo, checkedAt: number): void {
  try {
    window.localStorage.setItem(CACHE_KEY, JSON.stringify({ ...info, checkedAt }));
  } catch {
    // 存不了缓存不影响检查，下次重新请求就是
  }
}

function fromInfo(info: UpdateInfo, checkedAt: number): UpdateStatus {
  return isNewerVersion(info.latest, CURRENT)
    ? { state: "available", info, checkedAt }
    : { state: "latest", checkedAt };
}

function errorText(error: unknown): string {
  if (error instanceof DOMException && error.name === "AbortError") return "网络超时";
  const raw = error instanceof Error ? error.message : String(error ?? "");
  return raw.replace(/\s+/g, " ").trim() || "网络不通";
}

async function getJson(url: string, signal: AbortSignal): Promise<unknown> {
  const response = await fetch(url, {
    signal,
    headers: { Accept: "application/vnd.github+json" },
  });
  if (!response.ok) {
    const error = new Error(`GitHub 返回 ${response.status}`);
    (error as Error & { status?: number }).status = response.status;
    throw error;
  }
  return response.json();
}

interface GithubRelease {
  tag_name?: unknown;
  html_url?: unknown;
  body?: unknown;
  published_at?: unknown;
}

interface GithubTag {
  name?: unknown;
}

/** 取最新 release；仓库还没有 release 时退回 tags，保证第一次也能用 */
async function fetchLatest(signal: AbortSignal): Promise<UpdateInfo> {
  try {
    const data = (await getJson(`${API}/releases/latest`, signal)) as GithubRelease;
    const tag = typeof data.tag_name === "string" ? data.tag_name.trim() : "";
    if (!tag) throw new Error("GitHub 没有返回版本号");
    return {
      latest: tag.replace(/^v/i, ""),
      url:
        typeof data.html_url === "string" && data.html_url.startsWith("https://github.com/")
          ? data.html_url
          : `https://github.com/${REPO}/releases/tag/${encodeURIComponent(tag)}`,
      notes: typeof data.body === "string" ? data.body.slice(0, 4000) : "",
      publishedAt: typeof data.published_at === "string" ? data.published_at : "",
    };
  } catch (error) {
    const status = (error as Error & { status?: number }).status;
    if (status !== 404) throw error;
    const tags = (await getJson(`${API}/tags?per_page=1`, signal)) as GithubTag[];
    const tag = Array.isArray(tags) && typeof tags[0]?.name === "string" ? tags[0].name.trim() : "";
    if (!tag) throw new Error("仓库里还没有版本标签");
    return {
      latest: tag.replace(/^v/i, ""),
      url: `https://github.com/${REPO}/releases/tag/${encodeURIComponent(tag)}`,
      notes: "",
      publishedAt: "",
    };
  }
}

/**
 * 检查更新。
 * - 默认读 6 小时缓存，避免每次开面板都请求 GitHub（匿名接口每小时只有 60 次）；
 * - force=true 时忽略缓存，给设置页的“检查更新”按钮用。
 * 任何网络错误都折成 error 状态，不抛异常，调用方不需要 try/catch。
 */
export async function checkForUpdate(options: { force?: boolean } = {}): Promise<UpdateStatus> {
  const cached = readCache();
  if (!options.force && cached && Date.now() - cached.checkedAt < CACHE_MS) {
    return fromInfo(cached, cached.checkedAt);
  }

  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), 9000);
  try {
    const info = await fetchLatest(controller.signal);
    const checkedAt = Date.now();
    writeCache(info, checkedAt);
    return fromInfo(info, checkedAt);
  } catch (error) {
    const status = (error as Error & { status?: number }).status;
    const message =
      status === 403 || status === 429
        ? "检查太频繁，稍后再试"
        : status === 404
          ? "仓库里还没有版本"
          : errorText(error);
    // 手动检查失败要如实告诉用户；自动检查时调用方会自己忽略 error
    return { state: "error", message };
  } finally {
    window.clearTimeout(timer);
  }
}

/** 当前版本，方便设置页显示和测试 */
export function currentVersion(): string {
  return CURRENT;
}
