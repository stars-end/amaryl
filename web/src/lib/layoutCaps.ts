// Shared ultrawide content caps for Home and the Fleet views.
//
// Values are Tailwind arbitrary utilities so the `min-wide:` (1800px) and
// `min-ultra:` (2200px) variants come from the @theme breakpoints in
// styles.css (mirrored in feedDock.ts). Kept as exported strings so Home and
// all three Fleet views can share one definition.
export const HOME_CONTENT_CAP = 'max-w-[1224px] min-wide:max-w-[1680px] min-ultra:max-w-[2040px]'
export const HOME_HEADER_CAP = 'max-w-[1280px] min-wide:max-w-[1680px] min-ultra:max-w-[2040px]'
export const FLEET_CONTENT_CAP = 'max-w-[1440px] min-wide:max-w-[1760px] min-ultra:max-w-[2400px]'
