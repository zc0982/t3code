import {
  normalizeProviderAccentColor,
  providerAccentTagColors,
  providerInstanceInitials,
  providerInstanceTabMetrics,
} from "@t3tools/client-runtime/state/provider-instance-display";
import {
  isColoredProviderIconUrl,
  isSvgIconPayload,
  resolveProviderIconUrl,
} from "@t3tools/contracts/acpRegistry";
import { useAtomValue } from "@effect/atom-react";
import * as Effect from "effect/Effect";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { memo } from "react";
import { Image, type ImageStyleProps, Text, View } from "nitro-ui-renderer";
import { ImageLoader } from "nitro-ui-renderer/hybrids";

import { Icon } from "../../ui/Icon.tsx";
import { imageLoaderFor, svgImageLoaderFor } from "../../ui/RemoteImage.tsx";
import { rasterizeSvg } from "../../ui/uikit.ts";
import { useTheme } from "../../ui/theme.ts";
import { providerIcons } from "./icons/index.ts";

const boxLayoutBySize = new Map<number, { readonly width: number; readonly height: number }>();
function boxLayout(size: number) {
  let layout = boxLayoutBySize.get(size);
  if (layout === undefined) {
    layout = { width: size, height: size };
    boxLayoutBySize.set(size, layout);
  }
  return layout;
}

const OPACITY_STYLE_06 = { opacity: 0.6 } as const;
const OPACITY_STYLE_03 = { opacity: 0.3 } as const;
const acpStyleCache = new Map<string, ImageStyleProps>();
const opacityStyleCache = new Map<number, { readonly opacity: number }>();

function cachedOpacityStyle(opacity?: number): ImageStyleProps | undefined {
  if (opacity === undefined || opacity === 1) return undefined;
  if (opacity === 0.6) return OPACITY_STYLE_06;
  if (opacity === 0.3) return OPACITY_STYLE_03;
  let style = opacityStyleCache.get(opacity);
  if (style === undefined) {
    style = { opacity };
    opacityStyleCache.set(opacity, style);
  }
  return style;
}

const COLORED_ICON_PIXEL_SIZE = 144;
const MAX_COLORED_ICON_BYTES = 5 * 1024 * 1024;

async function loadColoredAcpIconLoader(url: string): Promise<ImageLoader | null> {
  const controller = new AbortController();
  try {
    const response = await fetch(url, { signal: controller.signal });
    if (!response.ok) return null;
    const contentLength = Number(response.headers.get("content-length"));
    if (Number.isFinite(contentLength) && contentLength > MAX_COLORED_ICON_BYTES) {
      controller.abort();
      return null;
    }
    const contentType = response.headers.get("content-type") ?? "";
    let buffer: ArrayBuffer;
    if (response.body && typeof response.body.getReader === "function") {
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let received = 0;
      let finished = false;
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) {
            finished = true;
            break;
          }
          received += value.byteLength;
          if (received > MAX_COLORED_ICON_BYTES) {
            controller.abort();
            return null;
          }
          chunks.push(value);
        }
      } finally {
        if (finished) reader.releaseLock();
        else void reader.cancel().catch(() => {});
      }
      const merged = new Uint8Array(received);
      let offset = 0;
      for (const chunk of chunks) {
        merged.set(chunk, offset);
        offset += chunk.byteLength;
      }
      buffer = merged.buffer;
    } else {
      buffer = await response.arrayBuffer();
      if (buffer.byteLength > MAX_COLORED_ICON_BYTES) {
        controller.abort();
        return null;
      }
    }
    const bytes = isSvgIconPayload(contentType, new Uint8Array(buffer))
      ? await rasterizeSvg(new TextDecoder().decode(buffer), COLORED_ICON_PIXEL_SIZE)
      : buffer;
    return new ImageLoader(async () => bytes, { allowCaching: true });
  } catch {
    return null;
  }
}

const coloredAcpIconAtom = Atom.family((url: string) =>
  Atom.make(Effect.promise(() => loadColoredAcpIconLoader(url))).pipe(Atom.setIdleTTL(60 * 60_000)),
);

const ColoredAcpIcon = memo(function ColoredAcpIcon(props: {
  readonly url: string;
  readonly size: number;
  readonly opacity?: number;
}) {
  const theme = useTheme();
  const loader = AsyncResult.getOrElse(useAtomValue(coloredAcpIconAtom(props.url)), () => null);
  if (loader === null) {
    return <Icon name="cpu" size={props.size} color={theme.secondary} opacity={props.opacity} />;
  }
  const opacityStyle = cachedOpacityStyle(props.opacity);
  return (
    <Image
      image={loader}
      resizeMode="contain"
      layout={boxLayout(props.size)}
      {...(opacityStyle === undefined ? {} : { style: opacityStyle })}
    />
  );
});

function isSvgIconUrl(url: string): boolean {
  try {
    return new URL(url).pathname.toLowerCase().endsWith(".svg");
  } catch {
    return false;
  }
}

function acpImageStyle(tintColor: string, opacity?: number): ImageStyleProps {
  const key = opacity === undefined || opacity === 1 ? tintColor : `${tintColor}@${opacity}`;
  let style = acpStyleCache.get(key);
  if (style === undefined) {
    if (acpStyleCache.size > 32) acpStyleCache.clear();
    style = opacity === undefined || opacity === 1 ? { tintColor } : { tintColor, opacity };
    acpStyleCache.set(key, style);
  }
  return style;
}

/**
 * The provider's mark from scripts/provider-icons.ts; drivers without one get a neutral glyph. An
 * ACP registry agent shows its official icon in the text color, as apps/mobile tints it.
 */
export const ProviderIcon = memo(function ProviderIcon(props: {
  readonly driver: string;
  readonly size: number;
  readonly iconUrl?: string | null | undefined;
  readonly opacity?: number;
}) {
  const theme = useTheme();
  const sizeLayout = boxLayout(props.size);
  const acpIconUrl = props.driver === "acpRegistry" ? resolveProviderIconUrl(props.iconUrl) : null;
  if (acpIconUrl !== null && isColoredProviderIconUrl(acpIconUrl)) {
    return <ColoredAcpIcon url={acpIconUrl} size={props.size} opacity={props.opacity} />;
  }
  if (acpIconUrl !== null) {
    // Official ACP registry icons are SVGs; Android BitmapFactory and UIImage cannot decode raw SVG.
    const loader = isSvgIconUrl(acpIconUrl)
      ? svgImageLoaderFor(acpIconUrl, Math.max(48, Math.round(props.size * 3)))
      : imageLoaderFor(acpIconUrl);
    return (
      <Image
        image={loader}
        resizeMode="contain"
        layout={sizeLayout}
        {...{ style: acpImageStyle(theme.foreground, props.opacity) }}
      />
    );
  }
  const icon = providerIcons[props.driver];
  if (icon === undefined) {
    return <Icon name="cpu" size={props.size} color={theme.secondary} opacity={props.opacity} />;
  }
  return (
    <Image
      image={icon[theme.appearance]}
      resizeMode="contain"
      layout={sizeLayout}
      {...(cachedOpacityStyle(props.opacity) === undefined
        ? {}
        : { style: cachedOpacityStyle(props.opacity) })}
    />
  );
});

/**
 * apps/mobile's ProviderInstanceIcon: the provider's mark, with the instance's initials in its
 * accent color when several instances of a driver could be confused.
 */
export const ProviderInstanceIcon = memo(function ProviderInstanceIcon(props: {
  readonly driver: string;
  readonly size: number;
  readonly iconUrl?: string | null | undefined;
  readonly displayName: string;
  readonly accentColor?: string | undefined;
  readonly badgeText?: string | undefined;
  /** What the icon sits on; the ring around the badge matches it. */
  readonly surfaceColor?: string | undefined;
  readonly showBadge: boolean;
  readonly opacity?: number;
}) {
  const theme = useTheme();
  const isDarkMode = theme.appearance === "dark";
  if (!props.showBadge) {
    return (
      <ProviderIcon
        driver={props.driver}
        size={props.size}
        iconUrl={props.iconUrl}
        opacity={props.opacity}
      />
    );
  }
  const accentColor = normalizeProviderAccentColor(props.accentColor);
  const tagColors = accentColor
    ? providerAccentTagColors(accentColor, theme.appearance)
    : isDarkMode
      ? { fill: "#454545", letters: "#ffffff" }
      : { fill: "#e4e4e7", letters: "#171717" };
  const tab = providerInstanceTabMetrics(props.size);
  const badgeDim = props.opacity !== undefined && props.opacity !== 1;
  return (
    <View layout={{ flexDirection: "row", alignItems: "flex-end" }}>
      <ProviderIcon
        driver={props.driver}
        size={props.size}
        iconUrl={props.iconUrl}
        opacity={props.opacity}
      />
      <View
        layout={{
          height: tab.height + tab.ring * 2,
          paddingLeft: tab.paddingHorizontal,
          paddingRight: tab.paddingHorizontal,
          borderWidth: tab.ring,
          marginLeft: -tab.overlap,
          marginBottom: -tab.drop,
          alignItems: "center",
          justifyContent: "center",
        }}
        style={{
          background: tagColors.fill,
          borderColor: props.surfaceColor ?? theme.screen,
          cornerRadius: tab.borderRadius + tab.ring,
          ...(badgeDim ? { opacity: props.opacity } : {}),
        }}
      >
        <Text
          fontSize={tab.fontSize}
          lineHeight={tab.height}
          fontWeight="bold"
          color={tagColors.letters}
          numberOfLines={1}
          iosRenderer="label"
        >
          {props.badgeText ?? providerInstanceInitials(props.displayName)}
        </Text>
      </View>
    </View>
  );
});
