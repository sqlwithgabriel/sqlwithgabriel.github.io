import type { ResolvedAstroPaperConfig } from "@/types/config";
import { getAssetPath } from "./withBase";
import { shortHash } from "./shortHash";
import { OG_DESIGN_VERSION } from "./ogCard";

const publicFiles = import.meta.glob("/public/*", { eager: false });

function existsInPublic(filename: string): boolean {
  return `/public/${filename}` in publicFiles;
}

/**
 * Resolves the absolute OG image path used for pages/posts.
 *
 * Security note: `site.ogImage` must be a single filename under `public/` to avoid
 * path traversal or referencing arbitrary files.
 *
 * Behavior:
 * - When `features.dynamicOgImage` is enabled, prefers `public/{site.ogImage}` when present,
 *   otherwise falls back to the generated `/og.png`.
 * - When disabled, requires `public/{site.ogImage}` to exist.
 */
export function resolveDefaultOgImagePath(
  config: ResolvedAstroPaperConfig
): string {
  const filename = config.site.ogImage;
  if (
    filename.includes("..") ||
    filename.includes("/") ||
    filename.includes("\\")
  ) {
    throw new Error(
      `site.ogImage must be a single filename in public/ (e.g. "default-og.jpg"), got "${filename}"`
    );
  }

  if (config.features.dynamicOgImage) {
    if (existsInPublic(filename)) return getAssetPath(filename);
    // Version by the inputs the generated image renders, so URL-keyed social
    // caches (LinkedIn, WhatsApp) refetch when they change.
    const { title, description, author, url } = config.site;
    const ogVersion = shortHash(
      [OG_DESIGN_VERSION, title, description, author, url].join("\n")
    );
    return `${getAssetPath("og.png")}?v=${ogVersion}`;
  }

  if (!existsInPublic(filename)) {
    throw new Error(
      `AstroPaper: missing public/${filename}. Add that file, or set site.ogImage to an existing file under public/, or enable features.dynamicOgImage to fall back to /og.png.`
    );
  }

  return getAssetPath(filename);
}
