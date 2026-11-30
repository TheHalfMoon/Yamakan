export type TimelineTrack = {
  id: string;
  name?: string;
  type: 'video' | 'audio';
  isLocked: boolean;
  isMuted: boolean;
  isTargeted?: boolean;
  isSolo?: boolean;
};

export type FilmLutId =
  | 'none'
  | 'kodak-2383'
  | 'kodak-portra-400'
  | 'fuji-400h'
  | 'fuji-3513'
  | 'cinestill-800t'
  | 'ilford-hp5'
  | 'bleach-bypass';

export type LutId = FilmLutId | 'custom';

export type CubeLut = {
  title?: string;
  size: number;
  domainMin: [number, number, number];
  domainMax: [number, number, number];
  data: Float32Array;
  is3d: boolean;
};

export type ClipFilters = {
  brightness: number;
  contrast: number;
  saturate: number;
  hueRotate: number;
  grain: number;
  halation: number;
  bloom: number;
  vignette: number;
  lut: LutId;
  lutIntensity: number;
  customLut?: CubeLut | null;
  customLutName?: string | null;
  /** Resolve-style primaries; baked into customLut when present. */
  colorWheels?: import('./utils/colorWheels').ColorWheelGrade | null;
};

export type MediaItem = {
  id: string;
  name: string;
  type: 'video' | 'image' | 'audio';
  url: string;
  // Project assets: content hash and waveform peak tiles (YU-016).
  hash?: string;
  peaksPath?: string;
  sourceUrl?: string;
  source: 'upload' | 'generated' | 'unsplash';
  generatedBy?: string;
  prompt?: string;
  duration?: number;
  originUrl?: string;
  originProjectPath?: string | null;
  videoVersions?: string[];
  selectedVideoIndex?: number;
  imageVersions?: string[];
  selectedVersionIndex?: number;
  analysisNotes?: string[];
};

export type Keyframe = {
  id: string;
  time: number;
  value: number;
  property: 'scale' | 'x' | 'y' | 'opacity' | 'volume' | 'effectIntensity' | 'textBlur';
  targetEffectId?: string;
  easing: 'linear' | 'ease-in' | 'ease-out' | 'ease-in-out';
};

export type TitleMotionPreset = 'slide-in' | 'soft-fade' | 'blur-settle' | 'clear';

export type SubtitleWordTiming = {
  text: string;
  start: number;
  end: number;
};

export type KenBurnsConfig = {
  enabled: boolean;
  start: { scale: number; x: number; y: number };
  end: { scale: number; x: number; y: number };
};

export type TimelineClip = {
  id: string;
  mediaId: string;
  trackId: string;
  start: number;
  end: number;
  duration: number;
  speed: number;
  sourceIn?: number;
  sourceOut?: number;
  /** When true, an embedded video element plays its soundtrack in preview. */
  soundEnabled?: boolean;
  volume?: number;
  blendMode?: 'normal' | 'screen' | 'overlay' | 'multiply' | 'darken' | 'lighten' | 'color-dodge' | 'soft-light' | 'difference';
  effect: EffectType | null;
  effects?: ClipEffectLayer[];
  filters?: ClipFilters;
  transitionOut?: {
    type: TransitionType;
    duration: number;
  };
  /** A dissolve into this clip, in frames. */
  dissolveInFrames?: number;
  textConfig?: {
    content: string;
    font: string;
    size: number;
    color: string;
    position: 'center' | 'top-left' | 'top-center' | 'top-right' | 'bottom-left' | 'bottom-center' | 'bottom-right';
    autoContrast?: boolean;
    motionPreset?: Exclude<TitleMotionPreset, 'clear'> | null;
    background?: {
      enabled?: boolean;
      color: string;
      opacity: number;
      paddingX: number;
      paddingY: number;
      radius: number;
      style?: 'plate' | 'lower-third-bar';
    };
  };
  subtitleSegment?: {
    groupId: string;
    sourceClipId: string;
    segmentIndex: number;
    startOffset: number;
    endOffset: number;
    words: SubtitleWordTiming[];
  };
  transform?: {
    scale: number;
    opacity: number;
    position: { x: number; y: number };
  };
  keyframes?: Keyframe[];
  chromaKey?: {
    color: string;
    tolerance: number;
  };
  kenBurns?: KenBurnsConfig;
};

export enum EffectType {
  GRAYSCALE = 'Grayscale',
  SEPIA = 'Sepia',
  INVERT = 'Invert',
  BLUR = 'Blur',
  VIBRANT = 'Vibrant',
  WARM_TONE = 'Warm Tone',
  COOL_TONE = 'Cool Tone',
  NOIR = 'Noir High Contrast',
  VHS = 'VHS Texture',
  VAN_GOGH = 'Van Gogh Stylize',
  ANIME = 'Anime Stylize',
  WATERCOLOR = 'Watercolor Stylize',
  COMIC = 'Comic Ink Stylize',
  FIRE_OVERLAY = 'Fire Overlay',
  LIGHTNING_OVERLAY = 'Lightning Overlay',
  EXPLOSION_OVERLAY = 'Explosion Burst',
  GLITCH_OVERLAY = 'Glitch Distortion',
  VEOGEN = 'Generate Video (Veo)',
  NANOGEN = 'Generate Image (Flash)',
  GEMINI_3_PRO_IMAGE = 'Generate Image (Gemini 3 Pro)',
  NANO_EDIT = 'Edit Image (Flash)',
  TTSGEN = 'Generate Speech (TTS)',
  IMAGEN_GEN = 'Generate Image (Imagen)',
  VIDEO_FROM_IMAGE = 'Generate Video from Image',
  NATIVE_SOLID_COLOR = 'Solid Color',
  CHROMA_KEY = 'Chroma Key',
  TEXT = 'Text Overlay',
  // Replicate Integrations
  REPLICATE_FLUX = 'Generate Image (Flux)',
  REPLICATE_SEEDREAM = 'Generate Image (Seedream 4.5)',
  REPLICATE_FLUX_EDIT = 'Edit Image (Flux)',
  REPLICATE_QWEN_EDIT = 'Edit Image (Qwen)',
  REPLICATE_UPSCALER = 'Upscale Image (Clarity)',
  OMNI_HUMAN = 'Avatar Video (OmniHuman)',
  WAN_ANIMATE_REPLACE = 'Avatar Replace (Wan Animate)',
  WAN_IMAGE_TO_VIDEO = 'Animate Image (Wan 2.2)',
  KLING_26 = 'Generate Video (Kling 2.6)',
  KLING_MOTION_CONTROL = 'Motion Control (Kling 2.6)',
}

export type ClipEffectLayer = {
  id: string;
  effect: EffectType;
  intensity: number;
  enabled?: boolean;
};

export enum TransitionType {
  CROSS_FADE = 'Cross Fade',
  FADE_TO_BLACK = 'Fade to Black',
  FADE_TO_WHITE = 'Fade to White',
  DIP_TO_WHITE = 'Dip to White',
  ZOOM_IN = 'Zoom In',
  SWIPE_LEFT = 'Swipe Left',
  GLITCH_CUT = 'Glitch Cut',
  WHIP_PAN = 'Whip Pan',
  LIGHTNING_FLASH = 'Lightning Flash',
  FILM_BURN = 'Film Burn',
}
