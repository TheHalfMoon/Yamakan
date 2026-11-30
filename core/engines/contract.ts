// Whether a local generative engine may run in this build. The version-1 engine contract that
// this file also held was retired on 2026-11-30 (founder decision); every engine now speaks the
// version-2 contract in ./contract-v2.ts.

/** Feature flag: real engines stay off; Studio/Director test against fake. */
export const ENGINE_ENABLED = false;
