/** Width of texts in the app's font, to size table columns so that nothing is cut off. */
let ctx: CanvasRenderingContext2D | null = null;

/** Rendered width in px of `text` at `sizePx` (semibold if `bold`). */
export function textWidth(text: string, sizePx: number, bold = false): number {
  ctx ??= document.createElement('canvas').getContext('2d');
  if (!ctx) return text.length * sizePx * 0.6;
  const family = getComputedStyle(document.body).fontFamily || 'Segoe UI, sans-serif';
  ctx.font = `${bold ? 600 : 400} ${sizePx}px ${family}`;
  return Math.ceil(ctx.measureText(text).width);
}

/**
 * Column width for the widest of `texts`: at least `min`, plus the cell's horizontal padding and
 * border (`extra`) and a little air.
 */
export function fitWidth(texts: string[], sizePx: number, min: number, extra: number, bold = false): number {
  let w = 0;
  for (const t of texts) w = Math.max(w, textWidth(t, sizePx, bold));
  return Math.max(min, w + extra + 4);
}
