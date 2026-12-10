#!/usr/bin/env sh
# Secret scan shared by the git hooks. Canonical copy:
# C:/Users/talys/ops/secret-scan/scan.sh (identical in every repo).
#
#   .gitleaks/scan.sh staged            scan the staged diff (pre-commit)
#   .gitleaks/scan.sh message FILE      scan a commit message (commit-msg)
#   .gitleaks/scan.sh push [REMOTE]     scan everything a push adds: diffs and
#                                       messages (pre-push, ref lines on stdin)
#   .gitleaks/scan.sh range BASE HEAD   scan commits BASE..HEAD
#   .gitleaks/scan.sh tree              scan every tracked file at HEAD
#
# Prints only file:line and the rule id, never the matched value. Blocks on
# any finding. Inline `gitleaks:allow` comments and .gitleaksignore files are
# ignored: the only allowlist is .gitleaks.toml, one file per entry, each
# with a reason. Fails closed: a missing gitleaks, an unreadable range or a
# scanner error all block.
set -u

root=$(git rev-parse --show-toplevel) || exit 2
cd "$root" || exit 2

if ! command -v gitleaks >/dev/null 2>&1; then
  for d in "${LOCALAPPDATA:-}/Microsoft/WinGet/Links" "$HOME/AppData/Local/Microsoft/WinGet/Links" "$HOME/.local/bin"; do
    if [ -x "$d/gitleaks" ] || [ -x "$d/gitleaks.exe" ]; then PATH="$d:$PATH"; break; fi
  done
fi
if ! command -v gitleaks >/dev/null 2>&1; then
  echo "secret-scan: gitleaks is not installed, so this is blocked." >&2
  echo "  Windows: winget install Gitleaks.Gitleaks   macOS: brew install gitleaks" >&2
  exit 1
fi

work=$(mktemp -d) || { echo "secret-scan: no temp folder; blocking." >&2; exit 1; }
trap 'rm -rf "$work"' EXIT
report="$work/report"
conf="$root/.gitleaks.toml"
tmpl="$root/.gitleaks/report.tmpl"
ignore="$root/.gitleaks"

findings_help() {
  echo "secret-scan: credential-shaped string(s) found. Fake values count too." >&2
  cat "$report" >&2
  echo "  Fix: build test values at runtime from parts ('post' + 'gres://'), use" >&2
  echo "  *.example.invalid hosts, or read real values from the environment." >&2
  echo "  A genuine exception needs a per-file [[allowlists]] entry with a reason" >&2
  echo "  in .gitleaks.toml." >&2
  echo "  A password-named string next to another string (or a method on a password-named" >&2
  echo "  variable called with a literal): split the pair, or use a non-password name." >&2
}

# gl SUBCOMMAND [ARGS...]  returns 0 only for a completed scan with no finding.
# gitleaks exits 0 when the git command it runs fails, so its error log is read
# as well: any error line blocks.
gl() {
  : >"$report"
  gitleaks "$@" \
    --config "$conf" \
    --gitleaks-ignore-path "$ignore" \
    --ignore-gitleaks-allow \
    --redact \
    --no-banner \
    --no-color \
    --log-level error \
    --report-format template \
    --report-template "$tmpl" \
    --report-path "$report" 2>"$work/err"
  status=$?
  if [ -s "$report" ] && grep -q '\[' "$report"; then
    findings_help
    return 1
  fi
  if [ "$status" -ne 0 ] || grep -qE '(^| )(ERR|FTL) ' "$work/err"; then
    cat "$work/err" >&2
    echo "secret-scan: gitleaks failed (exit $status) without findings; blocking." >&2
    return 1
  fi
  return 0
}

# Diffs of the commits named by the rev arguments. A merge is scanned for what
# its author added on top of the automatic merge (remerge diff): without this a
# value typed while resolving a conflict is never looked at.
# A remerge diff is empty for a merge of three or more parents, so those are
# scanned again against their first parent.
scan_commits() {
  gl git "--log-opts=--diff-merges=remerge $*" . || return 1
  octopus=$(git rev-list --min-parents=3 "$@") || { echo "secret-scan: cannot list the merges; blocking." >&2; return 1; }
  for c in $octopus; do
    gl git "--log-opts=--diff-merges=first-parent -1 $c" . || return 1
  done
}

# Messages of the commits named by the rev arguments.
scan_messages() {
  git log --format=%B "$@" >"$work/messages" || { echo "secret-scan: cannot read commit messages; blocking." >&2; return 1; }
  gl stdin <"$work/messages" && return 0
  for c in $(git rev-list "$@"); do
    git log -1 --format=%B "$c" >"$work/one"
    gl stdin <"$work/one" >/dev/null 2>&1 || echo "  in the message of commit $c" | cut -c1-40 >&2
  done
  return 1
}

# A config with no rules makes every scan pass. Prove this one still finds a
# value, built here from parts, before trusting any result.
printf 'sk%s%s\n' - "$(printf '%040d' 0 | tr 0 x)" >"$work/canary"
if gl stdin <"$work/canary" >/dev/null 2>&1 || ! grep -q '\[' "$report"; then
  echo "secret-scan: $conf does not detect a test value (empty or without [extend]?); blocking." >&2
  exit 1
fi

mode=${1:-staged}
case "$mode" in
  staged)
    # Inside a merge the index differs from HEAD by everything the other side
    # brings in, which is already committed there and was scanned there. Scan only
    # what this commit adds relative to the side being merged in: write the index
    # as a throwaway single-parent commit on top of MERGE_HEAD and scan that diff.
    # The commit object is unreferenced and is garbage-collected.
    if merge_head=$(git rev-parse -q --verify MERGE_HEAD); then
      tree=$(git write-tree) || exit 2
      tip=$(GIT_AUTHOR_NAME=secret-scan GIT_AUTHOR_EMAIL=secret-scan@example.invalid \
        GIT_COMMITTER_NAME=secret-scan GIT_COMMITTER_EMAIL=secret-scan@example.invalid \
        git commit-tree "$tree" -p "$merge_head" -m "secret-scan merge diff") || exit 2
      gl git "--log-opts=$merge_head..$tip" . || exit 1
    else
      gl git --pre-commit --staged . || exit 1
    fi
    ;;
  message)
    if [ -z "${2:-}" ]; then echo "usage: scan.sh message FILE" >&2; exit 2; fi
    case "$2" in
      /* | [A-Za-z]:*) file=$2 ;;
      *) file="$root/$2" ;;
    esac
    # `git commit -v` appends the diff below a scissors line and git cuts it, but
    # a message given with -m keeps that text. So below the line only the diff's
    # removed lines are left out.
    sed '/^# -\{24\} >8 -\{24\}$/,${/^-/d;}' "$file" >"$work/message" ||
      { echo "secret-scan: cannot read the commit message; blocking." >&2; exit 1; }
    [ -f "$file" ] || { echo "secret-scan: no commit message file; blocking." >&2; exit 1; }
    gl stdin <"$work/message" || { echo "  (in the commit message)" >&2; exit 1; }
    ;;
  push)
    remote=${2:-origin}
    cat >"$work/refs" || { echo "secret-scan: cannot read the pushed refs; blocking." >&2; exit 1; }
    bad=0
    while read -r lref lsha rref rsha; do
      [ -z "$lref" ] && continue
      if [ -z "$rsha" ]; then echo "secret-scan: unreadable ref line; blocking." >&2; exit 1; fi
      # All zeros: the ref is being deleted, nothing leaves this machine.
      case "$lsha" in *[!0]*) ;; *) continue ;; esac
      kind=$(git cat-file -t "$lsha") || { echo "secret-scan: cannot read $lref; blocking." >&2; exit 1; }
      # A tag can point at another tag, and every one of them is sent.
      object=$lsha
      while [ "$kind" = tag ]; do
        git cat-file tag "$object" >"$work/tag" || exit 1
        gl stdin <"$work/tag" || { echo "  (in the message of tag $lref)" >&2; bad=1; }
        object=$(sed -n '1s/^object //p' "$work/tag")
        kind=$(git cat-file -t "$object") || { echo "secret-scan: cannot read $lref; blocking." >&2; exit 1; }
      done
      tip=$(git rev-parse -q --verify "$lsha^{commit}") || { echo "secret-scan: $lref is not a commit; blocking." >&2; bad=1; continue; }
      # Commits the remote does not have yet.
      set -- "$tip" --not
      # A URL or path given instead of a remote name has no tracking refs.
      if git config --get "remote.$remote.url" >/dev/null 2>&1; then set -- "$@" "--remotes=$remote"; fi
      if known=$(git rev-parse -q --verify "$rsha^{commit}"); then set -- "$@" "$known"; fi
      count=$(git rev-list --count "$@") || { echo "secret-scan: cannot list the commits for $lref; blocking." >&2; bad=1; continue; }
      [ "$count" = 0 ] && continue
      scan_commits "$@" || bad=1
      scan_messages "$@" || bad=1
    done <"$work/refs"
    [ "$bad" = 0 ] || exit 1
    ;;
  range)
    if [ -z "${2:-}" ] || [ -z "${3:-}" ]; then echo "usage: scan.sh range BASE HEAD" >&2; exit 2; fi
    base=$(git rev-parse -q --verify "$2^{commit}") || { echo "secret-scan: unknown base $2; blocking." >&2; exit 1; }
    head=$(git rev-parse -q --verify "$3^{commit}") || { echo "secret-scan: unknown head $3; blocking." >&2; exit 1; }
    bad=0
    scan_commits "$base..$head" || bad=1
    scan_messages "$base..$head" || bad=1
    [ "$bad" = 0 ] || exit 1
    ;;
  tree)
    # Tracked files only, exactly as committed at HEAD. The [extend] path in
    # .gitleaks.toml is relative to the cwd, so run from a copy that has it.
    snap="$work/tree"
    mkdir -p "$snap"
    git archive HEAD | tar -x -C "$snap" || exit 2
    { cp .gitleaks.toml "$snap/.gitleaks.toml" && mkdir -p "$snap/.gitleaks" && cp .gitleaks/* "$snap/.gitleaks/"; } || exit 2
    cd "$snap" || exit 2
    conf=".gitleaks.toml"; tmpl=".gitleaks/report.tmpl"; ignore=".gitleaks"
    gl dir . ; status=$?
    cd "$root" || exit 2
    [ "$status" = 0 ] || exit 1
    ;;
  *)
    echo "usage: scan.sh staged | message FILE | push [REMOTE] | range BASE HEAD | tree" >&2
    exit 2
    ;;
esac
exit 0
