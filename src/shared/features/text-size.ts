// Text size (feature "text-size"): a per-device S / M / L / XL scale for the whole game view.
// Most of the stylesheet is in px, so the scale is applied with CSS `zoom` on <body> (set from
// html[data-text-size]); the layout reflows to the narrower effective width instead of
// overflowing sideways.

export const TEXT_SIZES = [
  {value: 's', label: 'S', name: 'Small', zoom: 0.9},
  {value: 'm', label: 'M', name: 'Medium', zoom: 1},
  {value: 'l', label: 'L', name: 'Large', zoom: 1.12},
  {value: 'xl', label: 'XL', name: 'Extra large', zoom: 1.25},
] as const

export type TextSize = (typeof TEXT_SIZES)[number]['value']

export const TEXT_SIZE_PREF = 'textSize'
export const TEXT_SIZE_DEFAULT: TextSize = 'm'

export function parseTextSize(v: unknown): TextSize {
  return TEXT_SIZES.some(s => s.value === v)
    ? (v as TextSize)
    : TEXT_SIZE_DEFAULT
}

export function textSizeZoom(v: unknown): number {
  const size = parseTextSize(v)
  return TEXT_SIZES.find(s => s.value === size)?.zoom ?? 1
}

/** Settings note under the picker. */
export function textSizeNote(v: unknown): string {
  const size = TEXT_SIZES.find(s => s.value === parseTextSize(v))
  if (!size || size.value === 'm') return 'Standard size.'
  return `${size.name}: text and buttons at ${Math.round(size.zoom * 100)}%.`
}
