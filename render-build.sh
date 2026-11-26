#!/bin/bash
# Render.com build script — installe yt-dlp ak ffmpeg
set -e

echo "==> Enstale yt-dlp..."
pip3 install -U yt-dlp

echo "==> Verifye ffmpeg..."
ffmpeg -version | head -1

echo "==> Build fini!"
