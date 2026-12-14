/**
 * What Google publishes about its own picture models and its model list does
 * not carry: the aspect ratios and resolutions each one takes, whether it can
 * leave the background clear, and what a picture costs. The list itself comes
 * from the live API; a model absent from this table is still offered, without
 * settings or a price.
 *
 * Read on 14 Dec 2026 from aistudio.google.com/docs/image-generation,
 * /docs/pricing and /docs/models/gemini-3.1-flash-lite-image.
 * @module @idealize/services/adapters/google-models
 */

/** One picture model's published settings and price. */
export interface GooglePictureModel {
  /** The `aspect_ratio` values it takes. */
  aspects: readonly string[]
  /** The `image_size` values it takes; empty when it takes none or only one. */
  sizes: readonly string[]
  /** True when it takes `background`, which can leave the picture's background clear. */
  background?: true
  /** US dollars for one picture at the size it makes when none is named. */
  usdPerImage: number
}

const COMMON_ASPECTS = ['1:1', '2:3', '3:2', '3:4', '4:3', '4:5', '5:4', '9:16', '16:9', '21:9'] as const
const WIDE_ASPECTS = [...COMMON_ASPECTS, '1:4', '4:1', '1:8', '8:1'] as const

/** The published facts by model id. */
export const GOOGLE_PICTURE_MODELS: Readonly<Record<string, GooglePictureModel>> = {
  'gemini-nano-banana-3': { aspects: WIDE_ASPECTS, sizes: ['1K', '2K', '4K', '8K'], background: true, usdPerImage: 0.0336 },
  'gemini-nano-banana-2.1': { aspects: WIDE_ASPECTS, sizes: ['1K', '2K', '4K'], usdPerImage: 0.0336 },
  // Google also names a 0.5K size here, spelled two ways in its own pages, so it is not offered.
  'gemini-3.1-flash-image': { aspects: WIDE_ASPECTS, sizes: ['1K', '2K', '4K'], usdPerImage: 0.067 },
  'gemini-3.1-flash-lite-image': { aspects: COMMON_ASPECTS, sizes: [], usdPerImage: 0.0336 },
  'gemini-3-pro-image': { aspects: COMMON_ASPECTS, sizes: ['1K', '2K', '4K'], usdPerImage: 0.134 },
  'gemini-2.5-flash-image': { aspects: COMMON_ASPECTS, sizes: [], usdPerImage: 0.039 },
}

/** The `background` values a model that takes the field accepts. */
export const GOOGLE_BACKGROUNDS: readonly string[] = ['auto', 'transparent', 'opaque']

/**
 * Whether a model id names one of Google's picture models. The list marks none
 * of them, so the id is what there is to go by.
 * @param id - the model id, without its `models/` prefix.
 * @returns true for the Nano Banana and `…-image` families.
 */
export function isPictureModel(id: string): boolean {
  return /(?:^|-)nano-banana(?:-|$)|-image(?:-|$)/.test(id)
}
