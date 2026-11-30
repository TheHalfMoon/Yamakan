# Historical Darzain document

This document has been superseded for the current Yamakan frontier. Read [ROADMAP.md](ROADMAP.md) and [the master plan](IMPLEMENTATION_PLAN.md). The [preserved historical version](history/darzain/RELEASE.md) records an earlier prototype scope; its requirements, phase numbering and tool qualifications do not define Yamakan approval or release status.

## Notices and the source offer (MPR-209)

Whatever a release is, it carries these, and they say the same:

- **The About panel**, opened from the page's footer: `NOTICE`, `LICENSE` and every file in `notices/`, in full, and the source offer for the AGPL-3.0 modules, with the location of Yamakan's source or the plain statement that none is configured.
- **The command `yamakan.about.notices`**, over REST and MCP, which gives the same index and texts, by each file's hash.
- **The SBOM**, `docs/evidence/sbom/yamakan-runtime.cdx.json` (`npm run sbom:check`), which a bundle carries as `sbom.cdx.json` with the Node it ships, beside `NOTICE`, `LICENSE` and `notices/`.
- **The FFmpeg build's corresponding source**: the release `ffmpeg-win64-r8-sources` of this repository holds it (`.github/workflows/ffmpeg-sources.yml`, `vendor/ffmpeg-win64-r8/SOURCES.json`), and is a draft that only the repository's writers can see. Before any bundle leaves the founder, that release is made public, which is a gate of any release; a bundle passed on while it is a draft carries GPL programs whose source its recipient cannot get. No written offer stands in for it (founder directive of 2026-11-30).
