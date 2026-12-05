<!--
  tallao — PixelSprite
  A small pixel-art drawing written as text, with optional frames: a character, a plant, an icon
  of a game. No image file: each frame is a list of rows, each character of a row a key of
  `palette`, and "." or a space is see-through. It draws as one SVG with one path per colour, so
  it stays sharp at any size and weighs a few hundred bytes.
  - `palette` maps keys to CSS colours, tokens included (`"rgb(var(--ta-accent))"`), so a sprite
    follows the theme.
  - `scale` is the CSS pixels per sprite pixel (default 1); `class` can size it instead.
  - Frames play left to right at `fps` (default 4), as a sprite sheet does, with CSS `steps()`:
    no script runs per frame. `playing={false}` shows the first frame.
  - Motion: a loop is ambient by default and plays only at the "full" motion level
    (tallao/motion). `ambient={false}` is for a loop that says something a person asked about
    (it plays at "calm" too). Reduced motion (the system setting or `data-tallao-motion="reduce"`)
    shows the first frame always.
  - It is decoration (`aria-hidden`) unless `label` names it; then it is an image with that name.
-->
<script lang="ts" module>
  /** One frame: rows of the same length; each character is a palette key, "." or " " see-through. */
  export type PixelFrame = readonly string[];

  /**
   * One SVG path per palette key: each run of the same key on a row becomes a rectangle.
   * Keys with no colour in the palette are left out by the component, not here.
   */
  export function pixelPaths(frame: PixelFrame, dx = 0): Map<string, string> {
    const paths = new Map<string, string>();
    frame.forEach((row, y) => {
      let x = 0;
      while (x < row.length) {
        const key = row[x];
        let end = x + 1;
        while (end < row.length && row[end] === key) end++;
        if (key !== "." && key !== " ") {
          const len = end - x;
          paths.set(key, (paths.get(key) ?? "") + `M${x + dx} ${y}h${len}v1h-${len}z`);
        }
        x = end;
      }
    });
    return paths;
  }

  /** The size of a frame: its longest row and its number of rows. */
  export function pixelSize(frame: PixelFrame): { width: number; height: number } {
    return { width: Math.max(0, ...frame.map((row) => row.length)), height: frame.length };
  }
</script>

<script lang="ts">
  import { cn } from "$lib/utils";

  interface Props {
    /** The frames, played in order. One frame is a still drawing. */
    frames: readonly PixelFrame[];
    /** Key → CSS colour. */
    palette: Record<string, string>;
    /** CSS pixels per sprite pixel. */
    scale?: number;
    /** Frames per second of the loop. */
    fps?: number;
    /** false shows the first frame. */
    playing?: boolean;
    /** An ambient loop (the default) plays only at the "full" motion level; false plays at "calm" too. */
    ambient?: boolean;
    /** Mirrors the drawing left to right. */
    flip?: boolean;
    /** Makes it an image with this name; without it the sprite is decoration. */
    label?: string;
    class?: string;
    /** Any other attribute goes to the root element. */
    [key: string]: unknown;
  }

  const {
    frames,
    palette,
    scale = 1,
    fps = 4,
    playing = true,
    ambient = true,
    flip = false,
    label,
    class: className = "",
    ...rest
  }: Props = $props();

  const size = $derived(frames.length > 0 ? pixelSize(frames[0]) : { width: 0, height: 0 });
  const count = $derived(Math.max(1, frames.length));
  const plays = $derived(playing && count > 1);
  /** Every frame side by side, as a sprite sheet: [frame][colour] → path. */
  const sheet = $derived(
    frames.map((frame, i) =>
      [...pixelPaths(frame, i * size.width)].filter(([key]) => palette[key] !== undefined)
    )
  );
</script>

<span
  {...rest}
  class={cn("ta-pixel", plays && "ta-pixel--play", ambient && "ta-pixel--ambient", flip && "ta-pixel--flip", className)}
  role={label ? "img" : undefined}
  aria-label={label}
  aria-hidden={label ? undefined : "true"}
  style:--ta-pixel-w={size.width}
  style:--ta-pixel-h={size.height}
  style:--ta-pixel-scale={scale}
  style:--ta-pixel-n={count}
  style:--ta-pixel-fps={fps}
>
  <svg
    class="ta-pixel-sheet"
    viewBox="0 0 {size.width * count} {size.height}"
    preserveAspectRatio="xMinYMin meet"
    shape-rendering="crispEdges"
    focusable="false"
    aria-hidden="true"
  >
    {#each sheet as paths, i (i)}
      <g class="ta-pixel-frame">
        {#each paths as [key, d] (key)}
          <path {d} style:fill={palette[key]} />
        {/each}
      </g>
    {/each}
  </svg>
</span>

<style>
  .ta-pixel {
    display: inline-block;
    position: relative;
    overflow: hidden;
    width: calc(var(--ta-pixel-w) * var(--ta-pixel-scale) * 1px);
    aspect-ratio: var(--ta-pixel-w) / var(--ta-pixel-h);
    line-height: 0;
    vertical-align: middle;
    image-rendering: pixelated;
  }
  .ta-pixel--flip {
    transform: scaleX(-1);
  }
  .ta-pixel-sheet {
    display: block;
    width: calc(var(--ta-pixel-n) * 100%);
    height: 100%;
  }

  /* A sprite sheet: the strip slides one frame at a time (steps), the last frame then the first. */
  .ta-pixel--play .ta-pixel-sheet {
    animation: ta-pixel-play calc(var(--ta-pixel-n) / var(--ta-pixel-fps) * 1s) steps(var(--ta-pixel-n)) infinite;
  }
  @keyframes ta-pixel-play {
    to {
      transform: translateX(-100%);
    }
  }

  /* "calm" stills the ambient loops; "reduce" and the system setting still all of them. */
  :global([data-tallao-motion="calm"]) .ta-pixel--ambient .ta-pixel-sheet,
  :global([data-tallao-motion="reduce"]) .ta-pixel-sheet {
    animation: none;
  }
  @media (prefers-reduced-motion: reduce) {
    .ta-pixel-sheet {
      animation: none;
    }
  }
</style>
