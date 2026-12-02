#!/usr/bin/env bash
# Installs FFmpeg and the DejaVu fonts on GitHub's Ubuntu machine for the qualification jobs.
#
# The package files are kept between runs: the first run on a runner image has apt fetch them
# into $HOME/media-debs, and the workflow keeps that folder, keyed by the image's exact version.
# Every run, kept files or not, installs through apt against Ubuntu's signed package index, so a
# kept file that is not the archive's is refused: a run with kept files only refreshes the index
# and installs them without downloading them (--no-download). When there are none, or they do not
# install, apt fetches the packages as before, with bounded tries. Either way the step fails unless
# ffmpeg, ffprobe and the font are there afterwards.
set -u
cache="$HOME/media-debs"
packages=(ffmpeg fonts-dejavu-core)
ready() {
  command -v ffmpeg >/dev/null && command -v ffprobe >/dev/null &&
    fc-list | grep -q "DejaVu Sans"
}
said() { echo "from=$1" >>"${GITHUB_OUTPUT:-/dev/null}"; }
# An array, not a function: timeout runs a command, and a function name would reach /usr/bin/apt.
apt=(sudo apt-get -o Acquire::Retries=2 -o Acquire::http::Timeout=30
  -o Dir::Cache::Archives="$cache")
mkdir -p "$cache/partial"
settle() {
  sudo rm -rf "$cache/partial" "$cache/lock"
  sudo chown -R "$(id -u):$(id -g)" "$cache"
}

for attempt in 1 2 3; do
  if timeout 60 "${apt[@]}" update; then
    if compgen -G "$cache/*.deb" >/dev/null &&
      timeout 240 "${apt[@]}" install -y --no-install-recommends --no-download "${packages[@]}" &&
      ready; then
      settle
      if [ "${MEDIA_CACHE_HIT:-}" = true ]; then
        echo "Installed FFmpeg and the fonts from the package files kept for this image, checked by apt."
        said kept
      else
        # No kept set was restored: these files came from an earlier try of this run.
        echo "Installed FFmpeg and the fonts from packages this run fetched, checked by apt."
        said fetched
      fi
      exit 0
    fi
    if compgen -G "$cache/*.deb" >/dev/null && [ "${MEDIA_CACHE_HIT:-}" = true ] && [ -z "${warned:-}" ]; then
      warned=1
      # A kept set that does not install stays under its key until the image changes; this run
      # fetches what it needs, and bumping the key's -v suffix replaces the set.
      echo "::warning::The package files kept for this image did not install; fetching them."
    fi
    # Without recommended packages (video drivers, speech models and the like) the download is
    # far smaller: FFmpeg's own libraries are hard dependencies, so they still come. A try that
    # was cut off resumes from what it fetched.
    if timeout 240 "${apt[@]}" install -y --no-install-recommends "${packages[@]}"; then
      if ! ready; then
        echo "FFmpeg or the fonts are missing after the install."
        exit 1
      fi
      settle
      said fetched
      exit 0
    fi
  fi
  echo "Package install attempt $attempt did not finish."
  # A try stopped while dpkg was installing would make every later one fail.
  sudo dpkg --configure -a || true
  sleep 15
done
exit 1
