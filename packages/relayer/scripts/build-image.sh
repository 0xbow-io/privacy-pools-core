#!/usr/bin/env bash
# Build the relayer image from the current commit, with build provenance
# (served by GET /version), and optionally push it.
#
# Usage: scripts/build-image.sh [--push] [--allow-dirty]
#   --push         push the image after building
#   --allow-dirty  build even with uncommitted changes (commit is suffixed "-dirty")
#
# Env:
#   IMAGE_REPO  image repo without tag, e.g. us-central1-docker.pkg.dev/<project>/relayer/nightly
#               (required with --push; local builds default to local/privacy-pools-relayer)
#   PLATFORM    default linux/amd64 (Cloud Run)
set -euo pipefail

PUSH=0
ALLOW_DIRTY=0
for arg in "$@"; do
  case "$arg" in
    --push) PUSH=1 ;;
    --allow-dirty) ALLOW_DIRTY=1 ;;
    -h|--help) sed -n '2,12p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "unknown argument: $arg" >&2; exit 2 ;;
  esac
done

RELAYER_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
REPO_ROOT="$(cd "$RELAYER_DIR/../.." && pwd)"
# The image is built from the repository root (for the workspace yarn.lock).
cd "$REPO_ROOT"
# Everything the image is built from.
INPUTS=(package.json yarn.lock packages/relayer)

if [ -z "${IMAGE_REPO:-}" ]; then
  if [ "$PUSH" -eq 1 ]; then
    echo "error: set IMAGE_REPO to the registry repo to push to," >&2
    echo "       e.g. IMAGE_REPO=us-central1-docker.pkg.dev/<project>/relayer/nightly" >&2
    exit 2
  fi
  IMAGE_REPO="local/privacy-pools-relayer"
fi
PLATFORM="${PLATFORM:-linux/amd64}"

SHA="$(git rev-parse HEAD)"
TAG="$SHA"
if [ -n "$(git status --porcelain -- "${INPUTS[@]}")" ]; then
  if [ "$ALLOW_DIRTY" -ne 1 ]; then
    echo "error: uncommitted changes in the image inputs; the image would not match $SHA." >&2
    echo "       commit or stash them, or pass --allow-dirty." >&2
    git status --short -- "${INPUTS[@]}" >&2
    exit 1
  fi
  SHA="$SHA-dirty"
  TAG="$SHA-$(date -u +%Y%m%d%H%M%S)"
fi
BUILD_DATE="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
IMAGE="$IMAGE_REPO:$TAG"

echo "building $IMAGE"
echo "  commit:   $SHA"
echo "  built at: $BUILD_DATE"
docker build \
  --platform "$PLATFORM" \
  --build-arg GIT_SHA="$SHA" \
  --build-arg BUILD_DATE="$BUILD_DATE" \
  -f packages/relayer/Dockerfile \
  -t "$IMAGE" \
  .

if [ "$PUSH" -eq 1 ]; then
  docker push "$IMAGE"
  echo "pushed $IMAGE"
else
  echo "built $IMAGE (not pushed; pass --push to push)"
fi
echo "deploy with: gcloud run deploy <service> --region us-east1 --image $IMAGE"
