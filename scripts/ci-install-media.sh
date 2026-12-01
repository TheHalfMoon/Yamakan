#!/usr/bin/env bash
# Installs FFmpeg and the DejaVu fonts on GitHub's Ubuntu machine for the qualification jobs.
#
# The packages are kept between runs: the first run on a runner image fetches them with apt
# (which verifies them against Ubuntu's signed archive) into $HOME/media-debs, and the workflow
# keeps that folder, keyed by the image's exact version. Later runs on the same image install
# those same files with dpkg and need no mirror. When there is no kept copy, or it does not
# install, apt fetches them as before, with bounded tries. Either way the step fails unless
# ffmpeg, ffprobe and the font are there afterwards.
set -u
cache="$HOME/media-debs"
packages=(ffmpeg fonts-dejavu-core)
ready() {
  command -v ffmpeg >/dev/null && command -v ffprobe >/dev/null &&
    fc-list | grep -q "DejaVu Sans"
}
said() { echo "from=$1" >>"${GITHUB_OUTPUT:-/dev/null}"; }

if compgen -G "$cache/*.deb" >/dev/null; then
  if sudo dpkg -i "$cache"/*.deb >/dev/null && ready; then
    echo "Installed FFmpeg and the fonts from the packages kept for this image."
    said kept
    exit 0
  fi
  echo "The kept packages did not install; fetching them."
  sudo dpkg --configure -a || true
fi

mkdir -p "$cache/partial"
for attempt in 1 2 3; do
  # Without recommended packages (video drivers, speech models and the like) the download is
  # far smaller: FFmpeg's own libraries are hard dependencies, so they still come. A try that
  # was cut off resumes from what it fetched.
  if timeout 60 sudo apt-get -o Acquire::Retries=2 -o Acquire::http::Timeout=30 update &&
    timeout 240 sudo apt-get -o Acquire::Retries=2 -o Acquire::http::Timeout=30 \
      -o Dir::Cache::Archives="$cache" -o APT::Keep-Downloaded-Packages=true \
      install -y --no-install-recommends "${packages[@]}"; then
    if ! ready; then
      echo "FFmpeg or the fonts are missing after the install."
      exit 1
    fi
    sudo rm -rf "$cache/partial" "$cache/lock"
    sudo chown -R "$(id -u):$(id -g)" "$cache"
    said fetched
    exit 0
  fi
  echo "Package install attempt $attempt did not finish."
  # A try stopped while dpkg was installing would make every later one fail.
  sudo dpkg --configure -a || true
  sleep 15
done
exit 1
