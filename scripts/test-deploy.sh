#!/usr/bin/env bash
#
# Sandbox tests for scripts/deploy.sh.
#
# Nothing here touches the real system: the git remote, the checkout, the
# systemd unit folder and the lock all live in a temp directory, and npm,
# systemctl, curl and flock are replaced by small stubs. Each scenario sets up
# a checkout that is live on commit A with a rolling tag pointing at commit B,
# runs the real deploy.sh against it, and checks what is left on disk.
#
# Usage: bash scripts/test-deploy.sh      (runs in CI; safe to run anywhere)
#
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
DEPLOY="${DEPLOY_SH:-${SCRIPT_DIR}/deploy.sh}"   # DEPLOY_SH: test another copy of the script
ROOT="$(mktemp -d)"
cleanup() { if [ -n "${ROOT}" ] && [ -d "${ROOT}" ]; then rm -rf "${ROOT}"; fi; }
trap cleanup EXIT

export GIT_AUTHOR_NAME=sandbox GIT_AUTHOR_EMAIL=sandbox@example.invalid
export GIT_COMMITTER_NAME=sandbox GIT_COMMITTER_EMAIL=sandbox@example.invalid

FAILS=0
check() { # description, actual, expected
  if [ "$2" = "$3" ]; then
    printf '  ok    %s\n' "$1"
  else
    printf '  FAIL  %s\n          expected: %s\n          actual:   %s\n' "$1" "$3" "$2"
    FAILS=$((FAILS + 1))
  fi
}

# ─── Stubs ────────────────────────────────────────────────────────────────────
mkdir -p "${ROOT}/bin"

cat > "${ROOT}/bin/npm" <<'STUB'
#!/usr/bin/env bash
# `npm ci` empties node_modules like the real one; flags make a step fail.
case "$1" in
  ci)
    rm -rf node_modules
    mkdir node_modules
    if [ -e "${SANDBOX_STATE}/fail-ci" ]; then
      echo half-installed > node_modules/marker
      echo "npm ci: simulated network failure" >&2
      exit 1
    fi
    git rev-parse HEAD > node_modules/marker
    ;;
  run)
    if [ -e "${SANDBOX_STATE}/fail-build" ]; then echo "build: simulated failure" >&2; exit 1; fi
    mkdir -p frontend/dist-next
    echo "build $(git rev-parse HEAD)" > frontend/dist-next/index.html
    ;;
esac
STUB

cat > "${ROOT}/bin/systemctl" <<'STUB'
#!/usr/bin/env bash
# "Restarting" the service means: it now runs whatever .deploy-sha names.
if [ "$1" = restart ]; then cat "${SANDBOX_CHECKOUT}/.deploy-sha" > "${SANDBOX_STATE}/running-sha"; fi
exit 0
STUB

cat > "${ROOT}/bin/curl" <<'STUB'
#!/usr/bin/env bash
# /api/health of the "running" commit; the commit named in fail-health never answers.
running="$(cat "${SANDBOX_STATE}/running-sha" 2>/dev/null || true)"
if [ -e "${SANDBOX_STATE}/fail-health" ] && [ "${running}" = "$(cat "${SANDBOX_STATE}/fail-health")" ]; then exit 22; fi
printf '{"status":"ok","commit":"%s"}' "${running:0:12}"
STUB

printf '#!/usr/bin/env bash\nexit 0\n' > "${ROOT}/bin/flock"
chmod +x "${ROOT}/bin/"*

# ─── Sandbox ──────────────────────────────────────────────────────────────────
# make_sandbox <name> <yes|no: does commit B change package.json?>
# Sets SB, STATE, CO, SHA_A, SHA_B.
make_sandbox() {
  local name="$1" deps_change="$2"
  SB="${ROOT}/${name}"; STATE="${SB}/state"; CO="${SB}/checkout"
  mkdir -p "${SB}/work/scripts" "${STATE}" "${SB}/systemd"
  cp "${SCRIPT_DIR}/dashboard.service" "${SCRIPT_DIR}/dashboard-deploy.service" \
     "${SCRIPT_DIR}/dashboard-deploy.timer" "${SB}/work/scripts/"
  echo '{"name":"sandbox","version":"1.0.0"}' > "${SB}/work/package.json"
  echo one > "${SB}/work/app.txt"
  (
    cd "${SB}/work" || exit 1
    git init -q -b master .
    git add -A && git commit -q -m A
    git clone -q --bare . ../origin.git
    git clone -q ../origin.git ../checkout
    if [ "${deps_change}" = yes ]; then
      echo '{"name":"sandbox","version":"2.0.0"}' > package.json
    else
      echo two > app.txt
    fi
    git commit -q -am B
    git tag deploy-ready
    git remote add origin ../origin.git
    git push -q origin master refs/tags/deploy-ready
  ) || { echo "sandbox setup failed for ${name}"; exit 1; }
  SHA_A="$(git -C "${CO}" rev-parse HEAD)"
  SHA_B="$(git -C "${SB}/work" rev-parse HEAD)"

  # The checkout is live on A, with the build before A still kept as dist.prev.
  mkdir -p "${CO}/frontend/dist" "${CO}/frontend/dist.prev" "${CO}/node_modules"
  echo "build ${SHA_A}" > "${CO}/frontend/dist/index.html"
  echo "build older-than-A" > "${CO}/frontend/dist.prev/index.html"
  echo "${SHA_A}" > "${CO}/node_modules/marker"
  printf '%s' "${SHA_A}" > "${CO}/.deploy-sha"
  printf '%s' "${SHA_A}" > "${STATE}/running-sha"
}

run_deploy() {
  (
    export PATH="${ROOT}/bin:${PATH}" SANDBOX_STATE="${STATE}" SANDBOX_CHECKOUT="${CO}"
    export DASHBOARD_DIR="${CO}" DASHBOARD_SYSTEMD_DIR="${SB}/systemd" DASHBOARD_LOCK_FILE="${SB}/lock"
    export HEALTH_TIMEOUT=3
    bash "${DEPLOY}"
  ) > "${SB}/log" 2>&1
  RC=$?
}

live_build() { cat "${CO}/frontend/dist/index.html" 2>/dev/null || echo "<missing>"; }
modules()    { cat "${CO}/node_modules/marker" 2>/dev/null || echo "<missing>"; }
head_sha()   { git -C "${CO}" rev-parse HEAD; }
running()    { cat "${STATE}/running-sha"; }
file()       { cat "$1" 2>/dev/null || echo "<missing>"; }
present()    { if [ -e "$1" ]; then echo yes; else echo no; fi; }

still_on_a() {
  check "exits non-zero"                       "$([ "${RC}" -ne 0 ] && echo yes || echo no)" yes
  check "checkout is back on A"                "$(head_sha)" "${SHA_A}"
  check "service runs A"                       "$(running)" "${SHA_A}"
  check ".deploy-sha names A"                  "$(file "${CO}/.deploy-sha")" "${SHA_A}"
  check "B is remembered as failed"            "$(file "${CO}/.deploy-failed-sha")" "${SHA_B}"
  check "live frontend is A's build"           "$(live_build)" "build ${SHA_A}"
  check "node_modules are A's"                 "$(modules)" "${SHA_A}"
  check "no saved node_modules left behind"    "$(present "${CO}/node_modules.prev")" no
  check "no half-built frontend left behind"   "$(present "${CO}/frontend/dist-next")" no
}

# ─── Scenarios ────────────────────────────────────────────────────────────────
echo "1. healthy deploy with a dependency change"
make_sandbox healthy yes
run_deploy
check "exits zero"                             "${RC}" 0
check "checkout is on B"                       "$(head_sha)" "${SHA_B}"
check "service runs B"                         "$(running)" "${SHA_B}"
check ".deploy-sha names B"                    "$(file "${CO}/.deploy-sha")" "${SHA_B}"
check "live frontend is B's build"             "$(live_build)" "build ${SHA_B}"
check "A's build is kept as dist.prev"         "$(file "${CO}/frontend/dist.prev/index.html")" "build ${SHA_A}"
check "node_modules are B's"                   "$(modules)" "${SHA_B}"
check "saved node_modules are dropped"         "$(present "${CO}/node_modules.prev")" no
check "units are installed"                    "$(present "${SB}/systemd/dashboard.service")" yes
run_deploy
check "a second run with nothing new is a no-op" "${RC}:$(head_sha)" "0:${SHA_B}"

echo "2. the build fails (no dependency change): the live frontend must stay A's, not the older dist.prev"
make_sandbox build-fails no
touch "${STATE}/fail-build"
run_deploy
still_on_a
rm "${STATE}/fail-build"
run_deploy
check "the failed commit is not retried"       "${RC}:$(head_sha)" "0:${SHA_A}"

echo "3. npm ci fails half-way: node_modules must come back without the network"
make_sandbox install-fails yes
touch "${STATE}/fail-ci"
run_deploy
still_on_a

echo "4. npm ci succeeds, then the build fails"
make_sandbox build-fails-after-install yes
touch "${STATE}/fail-build"
run_deploy
still_on_a

echo "5. the new version never becomes healthy"
make_sandbox unhealthy yes
printf '%s' "${SHA_B}" > "${STATE}/fail-health"
run_deploy
still_on_a

echo
if [ "${FAILS}" -eq 0 ]; then
  echo "deploy.sh: all checks passed"
else
  echo "deploy.sh: ${FAILS} check(s) FAILED"
  exit 1
fi
