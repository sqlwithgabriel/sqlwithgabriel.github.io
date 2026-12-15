import sharp from "sharp";
import logoSvg from "@/assets/icons/IconLogo.svg?raw";
import { titleWords } from "@/utils/titleMarkup";

/**
 * Bump when the OG card design changes: it is part of the `?v=` hash on
 * og:image URLs, so URL-keyed social caches (LinkedIn, WhatsApp) refetch.
 */
export const OG_DESIGN_VERSION = "og-design-2";

// Dark theme tokens (src/styles/theme.css) plus a navy background for cards.
const OG = {
  bg: "#0b1a33",
  fg: "#e6edf3",
  accent: "#58a6ff",
  mutedFg: "#9aa7b8",
};

type Node = {
  type: string;
  props: Record<string, unknown>;
};

const h = (
  type: string,
  style: Record<string, unknown>,
  ...children: (Node | string | (Node | string)[])[]
): Node => ({
  type,
  props: { style: { display: "flex", ...style }, children: children.flat() },
});

let logoDataUri: Promise<string> | undefined;
const getLogo = () =>
  (logoDataUri ??= sharp(
    Buffer.from(logoSvg.replaceAll("currentColor", OG.accent)),
    { density: 300 }
  )
    .resize(80, 80)
    .png()
    .toBuffer()
    .then(png => `data:image/png;base64,${png.toString("base64")}`));

/** Smaller type for longer titles so they stay within three lines. */
const titleFontSize = (title: string) => {
  const n = title.replace(/~~/g, "").length;
  return n <= 45 ? 78 : n <= 60 ? 67 : 59;
};

type OgCardInput =
  | { kind: "post"; title: string; author: string; siteTitle: string; host: string }
  | { kind: "home"; siteTitle: string; description: string; author: string; host: string };

/** Satori element tree for the 1200x630 OG card (design A, minimal navy). */
export async function ogCard(input: OgCardInput): Promise<Node> {
  const logo = await getLogo();

  const top = h(
    "div",
    { alignItems: "center", fontSize: 28, color: OG.mutedFg, fontWeight: 700 },
    {
      type: "img",
      props: { src: logo, width: 40, height: 40, style: { marginRight: 14 } },
    },
    input.siteTitle
  );

  const middle =
    input.kind === "post"
      ? h(
          "div",
          {
            flexWrap: "wrap",
            fontSize: titleFontSize(input.title),
            fontWeight: 700,
            lineHeight: 1.15,
            color: OG.fg,
            maxHeight: 300,
            overflow: "hidden",
          },
          titleWords(input.title).map(({ text, strike }) =>
            h(
              "span",
              {
                marginRight: "0.28em",
                ...(strike && {
                  textDecoration: "line-through",
                  color: OG.mutedFg,
                }),
              },
              text
            )
          )
        )
      : h(
          "div",
          { flexDirection: "column" },
          h("div", { fontSize: 104, fontWeight: 700, color: OG.fg }, input.siteTitle),
          h(
            "div",
            {
              fontSize: 36,
              lineHeight: 1.4,
              color: OG.mutedFg,
              marginTop: 24,
              maxWidth: 940,
            },
            input.description
          )
        );

  const bottom = h(
    "div",
    { justifyContent: "space-between", fontSize: 26, color: OG.mutedFg },
    h(
      "span",
      {},
      "by",
      h("span", { color: OG.fg, fontWeight: 700, marginLeft: 14 }, input.author)
    ),
    h("span", { color: OG.accent, fontWeight: 700 }, input.host)
  );

  return h(
    "div",
    {
      width: "100%",
      height: "100%",
      position: "relative",
      flexDirection: "column",
      justifyContent: "space-between",
      padding: "64px 80px 56px 96px",
      background: OG.bg,
      color: OG.fg,
      fontFamily: "Google Sans Code",
    },
    h("div", {
      position: "absolute",
      left: 0,
      top: 0,
      bottom: 0,
      width: 14,
      background: OG.accent,
    }),
    top,
    h(
      "div",
      { flexDirection: "column" },
      h("div", {
        width: 96,
        height: 6,
        background: OG.accent,
        marginBottom: 32,
        borderRadius: 3,
      }),
      middle
    ),
    bottom
  );
}
