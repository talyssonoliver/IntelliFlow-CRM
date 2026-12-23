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
# any finding. Inline `gitleaks:allow` comments are ignored and a
# .gitleaksignore file blocks: the only allowlist is .gitleaks.toml, one file per entry, each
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
shared="$root/.gitleaks/shared.toml"
tmpl="$root/.gitleaks/report.tmpl"
rundir=$root
# A replace ref can stand in for any commit and hide what is really sent.
GIT_NO_REPLACE_OBJECTS=1
export GIT_NO_REPLACE_OBJECTS

# gitleaks reads a .gitleaksignore from the folder it scans whatever it is told,
# so its presence blocks. The ignore path it is given is an empty folder.
if [ -e "$root/.gitleaksignore" ] || [ -e "$root/.gitleaks/.gitleaksignore" ]; then
  echo "secret-scan: a .gitleaksignore file is present; it would hide findings. Remove it. Blocking." >&2
  exit 1
fi
ignore="$work/noignore"
mkdir "$ignore" || exit 1
# This machine's git settings must not change the diffs that are read: forced
# colour blinds gitleaks, and a personal attributes file can hide a file.
GIT_CONFIG_PARAMETERS="${GIT_CONFIG_PARAMETERS:+$GIT_CONFIG_PARAMETERS }'color.ui=never' 'color.diff=never' 'diff.color=never' 'core.attributesFile=/dev/null' 'i18n.logOutputEncoding=UTF-8'"
export GIT_CONFIG_PARAMETERS
local_attr=$(git rev-parse --git-path info/attributes) || exit 2
if [ -f "$local_attr" ] && grep -v '^[[:space:]]*#' "$local_attr" | grep -qE '[[:space:]][-!]?(diff|filter|binary)([=[:space:]]|$)'; then
  echo "secret-scan: $local_attr sets diff, filter or binary; it can hide files from the scan. Remove those lines. Blocking." >&2
  exit 1
fi
# Git reads no .gitattributes from the repository while it is being scanned, so
# an attribute cannot hide a file from the diff.
attr=$(git hash-object -t tree /dev/null) || exit 2

findings_help() {
  echo "secret-scan: credential-shaped string(s) found. Fake values count too." >&2
  cat "$report" >&2
  echo "  Fix: build test values at runtime from parts ('post' + 'gres://'), use" >&2
  echo "  *.example.invalid hosts, or read real values from the environment." >&2
  echo "  A genuine exception needs a per-file [[allowlists]] entry with a reason" >&2
  echo "  in .gitleaks.toml." >&2
  echo "  A file reported as f~<name>~<hash>~scanned-as-text is a copy of a lock or" >&2
  echo "  binary file: the allowlist path must match that name, not the real path." >&2
  echo "  A password-named string next to another string (or a method on a password-named" >&2
  echo "  variable called with a literal): split the pair, or use a non-password name." >&2
}

# gl SUBCOMMAND [ARGS...]  returns 0 only for a completed scan with no finding.
# gitleaks exits 0 when the git command it runs fails, so its error log is read
# as well: any error line blocks.
gl() {
  : >"$report"
  # The config's [extend] path is relative to the folder gitleaks runs in.
  (cd "$rundir" && GIT_ATTR_SOURCE=$attr gitleaks "$@" \
    --config "$conf" \
    --gitleaks-ignore-path "$ignore" \
    --ignore-gitleaks-allow \
    --redact \
    --no-banner \
    --no-color \
    --log-level error \
    --report-format template \
    --report-template "$tmpl" \
    --report-path "$report") 2>"$work/err"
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
  gl git "--log-opts=--diff-merges=remerge $*" "$root" || return 1
  octopus=$(git rev-list --min-parents=3 "$@") || { echo "secret-scan: cannot list the merges; blocking." >&2; return 1; }
  for c in $octopus; do
    gl git "--log-opts=--diff-merges=first-parent -1 $c" "$root" || return 1
  done
}

# Scans a folder of files as they are, with this repository's config.
scan_dir() {
  # `gitleaks dir` silently skips a file whose first bytes look like a program,
  # an archive or a PDF. A leading space stops that and keeps the line numbers.
  perl -MFile::Find -e '
    find({ no_chdir => 1, wanted => sub {
      return if -l $_ || !-f _;
      open my $h, "+<:raw", $_ or die "open: $!\n";
      local $/;
      my $data = <$h>;
      seek $h, 0, 0 or die "seek: $!\n";
      print {$h} " ", defined $data ? $data : "" or die "write: $!\n";
      close $h or die "close: $!\n";
    } }, $ARGV[0]);' "$1" ||
    { echo "secret-scan: cannot prepare the files for scanning; blocking." >&2; return 1; }
  { mkdir -p "$1/.gitleaks" && cp "$conf" "$1/.gitleaks.toml" &&
    cp "$shared" "$1/.gitleaks/shared.toml" && cp "$tmpl" "$1/.gitleaks/report.tmpl"; } || return 1
  rm -f "$1/.gitleaksignore"
  (rundir=$1; conf=.gitleaks.toml; tmpl=$1/.gitleaks/report.tmpl; gl dir .)
}

# A file git will not show as text (UTF-16, a NUL byte) is missing from every
# diff. Each one is scanned whole, with the NUL bytes removed. gitleaks also
# skips some paths whatever they hold (its default allowlist: images, fonts,
# documents, lock files, node_modules, anything with gitleaks.toml in it, ...),
# so those are scanned whole too. A skipped name is flattened into one with no
# folder and no dot, which none of those patterns matches. An archive extension
# counts anywhere in the name. The patterns are matched against the lower-cased
# path, so they are wider than the originals, never narrower.
skipped_ext='[.](bmp|gif|jpe?g|png|svg|tiff?|eot|[ot]tf|woff2?|docx?|xlsx?|pdf|bin|socket|vsidx|v2|suo|wsuo|dll|pdb|exe|gltf|gem)"?$|dll"?$|[.](zip|gz|tgz|tar|rar|7z|bz2|xz|zst|lz4|br|sz|zz)'
skipped_name='gitleaks[.]toml|go[.](mod|sum|work([.]sum)?)"?$|(^|/)(gradlew([.]bat)?|gradle[.]lockfile|mvnw([.]cmd)?|deno[.]lock|npm-shrinkwrap[.]json|package-lock[.]json|pnpm-lock[.]yaml|yarn[.]lock|javascript[.]json|pipfile[.]lock|poetry[.]lock|[.]git)"?$'
skipped_dir='(^|/)(node_modules|bower_components)(/|"?$)|(^|/)vendor/(modules[.]txt|bundle|ruby|github[.]com|golang[.]org/x|google[.]golang[.]org|gopkg[.]in|istio[.]io|k8s[.]io|sigs[.]k8s[.]io)|(^|/)[.]mvn/wrapper/mavenwrapperdownloader[.]java|(^|/)v?env/lib|(^|/)virtualenv/lib|(^|/)lib(64)?/python[23]([.][0-9]+)+|(^|/)python/[23]([.][0-9]+)+/lib|[.]dist-info(/|"?$)'
skipped_other='(^|/)(angular|bootstrap|jquery(-?ui)?|plotly|swagger-?ui)[a-z0-9.-]*[.]js([.]map)?"?$|verification-metadata[.]xml|database.refactorlog'
skipped="$skipped_ext|$skipped_name|$skipped_dir|$skipped_other"
# Turns numstat lines into "<commit> TAB <b|t> TAB <path>" for the files to scan.
pick_files() {
  awk -F'\t' -v skipped="$skipped" '
    /^\001/ { c = substr($0, 2); next }
    NF >= 3 {
      kind = ($1 == "-" && $2 == "-") ? "b" : "t"
      if (kind == "b" || tolower($3) ~ skipped || index($3, "\305\277") || index($3, "\342\204\252") || $3 ~ /(^|\/)(nul|con|aux|prn|com[0-9]|lpt[0-9])([.\/]|$)/ || $3 ~ /~[0-9]|[. ](\/|$)/) print (c == "" ? "-" : c) "\t" kind "\t" $3
    }' "$work/numstat" >"$work/binary" || return 1
  if cut -f3- "$work/numstat" | grep -qi 'scanned-as-text'; then
    echo "secret-scan: a file name holding 'scanned-as-text' is reserved for the scanner's copies; rename it. Blocking." >&2
    return 1
  fi
  cut -f3- "$work/binary" | sort -u | tr 'A-Z' 'a-z' | sort | uniq -d >"$work/dups"
}
apart=0
# add_blob REV PATH DIR KIND   (empty REV = the index)
add_blob() {
  case "$2" in '"'*) echo "secret-scan: a binary file has a name that cannot be read; blocking." >&2; return 1 ;; esac
  # A submodule entry is a commit id, not a file.
  entry=$(if [ -n "$1" ]; then git --literal-pathspecs ls-tree "$1" -- "$2"; else git --literal-pathspecs ls-files -s -- "$2"; fi) ||
    { echo "secret-scan: cannot read $2; blocking." >&2; return 1; }
  case "$entry" in 160000*) mkdir -p "$3"; return ;; esac
  { mkdir -p "$3/$(dirname -- "$2")" && git cat-file blob "$1:$2" >"$work/blob"; } ||
    { echo "secret-scan: cannot read $2; blocking." >&2; return 1; }
  dest="$3/$2"
  lower=$(printf '%s' "$2" | tr 'A-Z' 'a-z')
  flatten=0
  # gitleaks ignores case the Unicode way: these two letters fold to s and k.
  folded=$(printf '%s' "$lower" | LC_ALL=C sed "s/$(printf '\305\277')/s/g; s/$(printf '\342\204\252')/k/g")
  printf '%s' "$folded" | grep -qE "$skipped" && flatten=1
  # Names Windows would alter or send to a device, and the scanner's own config
  # names: a copy under the real path could be lost.
  printf '%s' "$folded" | grep -qE '(^[.]gitleaks)|[. ](/|$)|:|(^|/)(nul|con|aux|prn|com[0-9]|lpt[0-9])([./]|$)' && flatten=1
  if [ "$flatten" = 1 ]; then
    # Flattened and dot-free, with a hash so two paths cannot share a copy. The
    # end of a real extension is kept: some rules only look at .yml or .ts.
    flat=$(printf '%s' "$2" | tr '/.' '~_' | LC_ALL=C tr -c 'A-Za-z0-9~_-' '_' | tail -c 120)
    hash=$(printf '%s' "$2" | git hash-object --stdin | cut -c1-8) || return 1
    ext=txt
    printf '%s' "$folded" | grep -qE "$skipped_ext" || case "${lower##*/}" in *.*) ext=${lower##*.} ;; esac
    # An extension gitleaks would skip again, or could fold to one, is not kept.
    printf '%s' "$ext" | LC_ALL=C grep -q '[^a-z0-9_-]' && ext=txt
    [ -n "$ext" ] || ext=txt
    printf '%s' "scanned-as-text.$ext" | grep -qE "$skipped" && ext=txt
    dest="$3/f~$flat~$hash~scanned-as-text.$ext"
    # A flattened path gitleaks would still skip (Database_refactorlog) is dropped.
    printf '%s' "${dest##*/}" | tr 'A-Z' 'a-z' | grep -qE "$skipped" && dest="$3/f~$hash~scanned-as-text.$ext"
  fi
  # The file system also decides what is one file: Windows folds accented letters,
  # which `tr` above does not. Tree mode writes over its own checkout, which has
  # already refused names that collide, so an existing file there is expected.
  if [ "$flatten" = 0 ] && { { [ "$3" != "${snap:-}" ] && [ -e "$dest" ]; } || grep -qxF -- "$lower" "$work/dups" 2>/dev/null || printf '%s' "$2" | grep -qE '~[0-9]'; }; then
    apart=$((apart + 1))
    dest="$3.apart$apart/$2"
    mkdir -p "$3.apart$apart/$(dirname -- "$2")" || return 1
  fi
  tr -d '\000' <"$work/blob" >"$dest" || { echo "secret-scan: cannot write a copy of $2; blocking." >&2; return 1; }
}
scan_binary_commits() {
  GIT_ATTR_SOURCE=$attr git -c core.quotepath=off log --format='%x01%H' --numstat --no-renames --diff-filter=d --diff-merges=first-parent "$@" >"$work/numstat" ||
    { echo "secret-scan: cannot list the changed files; blocking." >&2; return 1; }
  pick_files || return 1
  [ -s "$work/binary" ] || return 0
  rm -rf "$work/blobs"
  while IFS='	' read -r c kind p; do add_blob "$c" "$p" "$work/blobs/$c" "$kind" || return 1; done <"$work/binary"
  found=0
  for d in "$work/blobs"/*; do
    scan_dir "$d" || { echo "  (in commit $(basename "$d" | cut -c1-12))" >&2; found=1; }
  done
  return "$found"
}
scan_binary_staged() {
  GIT_ATTR_SOURCE=$attr git -c core.quotepath=off diff --cached --numstat --no-renames --diff-filter=d >"$work/numstat" ||
    { echo "secret-scan: cannot list the staged files; blocking." >&2; return 1; }
  pick_files || return 1
  [ -s "$work/binary" ] || return 0
  rm -rf "$work/blobs"
  while IFS='	' read -r c kind p; do add_blob "" "$p" "$work/blobs/index" "$kind" || return 1; done <"$work/binary"
  found=0
  for d in "$work/blobs"/*; do scan_dir "$d" || found=1; done
  return "$found"
}

# The allowlist, the rules and the report template come from the index, never
# from the files on disk: an edit that is not staged could exempt anything. A
# config outside the repository (the maintained hooks' copy for old branches) is
# read where it is.
load_config() {
  # staged and message scans judge what is about to be committed (the index); the
  # others judge commits already made, so only the committed config counts.
  case "${1:-}" in
    staged | message) cfg_rev=: cfg_where="the index" ;;
    *) cfg_rev=HEAD: cfg_where="the last commit" ;;
  esac
  mkdir -p "$work/cfg/.gitleaks" || return 1
  for f in "$conf:.gitleaks.toml" "$shared:.gitleaks/shared.toml" "$tmpl:.gitleaks/report.tmpl"; do
    name=${f##*:}
    path=${f%:*}
    case "$path" in
      "$root"/*)
        git cat-file blob "$cfg_rev$name" >"$work/cfg/$name" 2>/dev/null ||
          { echo "secret-scan: $name is not in $cfg_where (commit or git add it); blocking." >&2; return 1; } ;;
      *) cp "$path" "$work/cfg/$name" || return 1 ;;
    esac
  done
  rundir="$work/cfg"
  conf="$work/cfg/.gitleaks.toml"
  shared="$work/cfg/.gitleaks/shared.toml"
  tmpl="$work/cfg/.gitleaks/report.tmpl"
}

# The commits the remote already has are asked of the remote itself. The local
# refs/remotes/* are just files: a forged one would take commits out of the scan.
# Writes to $work/have the edge of what the remote has, as ^<sha> lines.
remote_has() {
  git remote get-url --push --all "$1" >"$work/urls" 2>/dev/null || printf '%s\n' "$1" >"$work/urls"
  [ -s "$work/urls" ] || { echo "secret-scan: no push URL for $1; blocking." >&2; return 1; }
  # A remote with several push URLs sends to all of them, and the hook is told
  # only the name: a commit is left out only when every URL already has it.
  : >"$work/have"
  first=1
  while IFS= read -r url; do
    GIT_TERMINAL_PROMPT=0 git ls-remote -- "$url" >"$work/remote" 2>"$work/err" ||
      { cat "$work/err" >&2; echo "secret-scan: cannot ask the remote which commits it has; blocking." >&2; return 1; }
    # Without the remote's default branch here, a new branch would be scanned from
    # the first commit. Fetch it; no ref is written.
    head=$(awk '$2 == "HEAD" { print $1 }' "$work/remote")
    if [ -n "$head" ] && ! git cat-file -e "$head" 2>/dev/null; then
      GIT_TERMINAL_PROMPT=0 git fetch -q --no-tags --no-write-fetch-head -- "$url" HEAD >/dev/null 2>&1
    fi
    awk '{ print $1 "^{commit}" }' "$work/remote" | git cat-file --batch-check='%(objectname) %(objecttype)' |
      awk '$2 == "commit" { print "^" $1 }' | sort -u >"$work/have.one"
    if [ "$first" = 1 ]; then cp "$work/have.one" "$work/have"; first=0; else comm -12 "$work/have" "$work/have.one" >"$work/have.new" && mv "$work/have.new" "$work/have"; fi
  done <"$work/urls"
}

config_is_committed() {
  git diff --quiet HEAD -- .gitleaks.toml .gitleaks/shared.toml && return 0
  echo "secret-scan: .gitleaks.toml or shared.toml has uncommitted changes; commit or undo them. Blocking." >&2
  return 1
}

# Author, committer and message of the commits named by the rev arguments.
scan_messages() {
  git log --format='%an <%ae>%n%cn <%ce>%n%B' "$@" >"$work/messages" || { echo "secret-scan: cannot read commit messages; blocking." >&2; return 1; }
  gl stdin <"$work/messages" && return 0
  for c in $(git rev-list "$@"); do
    git log -1 --format='%an <%ae>%n%cn <%ce>%n%B' "$c" >"$work/one"
    gl stdin <"$work/one" >/dev/null 2>&1 || echo "  in the message of commit $c" | cut -c1-40 >&2
  done
  return 1
}

load_config "${1:-}" || exit 1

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
      gl git "--log-opts=$merge_head..$tip" "$root" || exit 1
      scan_binary_commits "$merge_head..$tip" || exit 1
    else
      gl git --pre-commit --staged "$root" || exit 1
      scan_binary_staged || exit 1
    fi
    ;;
  message)
    if [ -z "${2:-}" ]; then echo "usage: scan.sh message FILE" >&2; exit 2; fi
    case "$2" in
      /* | [A-Za-z]:*) file=$2 ;;
      *) file="$root/$2" ;;
    esac
    [ -f "$file" ] || { echo "secret-scan: no commit message file; blocking." >&2; exit 1; }
    # `git commit -v` appends the diff below a scissors line and git cuts it, but
    # a message given with -m keeps that text. So below the line only lines this
    # commit really removes are left out (HEAD^ covers --amend).
    {
      git diff --cached -U0 --no-color --no-ext-diff
      git diff --cached -U0 --no-color --no-ext-diff HEAD^ 2>/dev/null
    } | grep '^-' | tr -d '\r' >"$work/removed"
    tr -d '\r' <"$file" | awk -v list="$work/removed" '
      BEGIN { while ((getline l < list) > 0) gone[l] = 1 }
      /^# -+ >8 -+$/ { cut = 1 }
      cut && ($0 in gone) { next }
      { print }' >"$work/message" ||
      { echo "secret-scan: cannot read the commit message; blocking." >&2; exit 1; }
    gl stdin <"$work/message" || { echo "  (in the commit message)" >&2; exit 1; }
    ;;
  push)
    config_is_committed || exit 1
    remote=${2:-origin}
    cat >"$work/refs" || { echo "secret-scan: cannot read the pushed refs; blocking." >&2; exit 1; }
    bad=0
    asked=0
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
      if [ "$asked" = 0 ]; then remote_has "$remote" || exit 1; asked=1; fi
      { printf '%s\n' "$tip"; cat "$work/have"; if known=$(git rev-parse -q --verify "$rsha^{commit}"); then printf '^%s\n' "$known"; fi; } >"$work/revs"
      git rev-list --boundary --stdin <"$work/revs" >"$work/walk" ||
        { echo "secret-scan: cannot list the commits for $lref; blocking." >&2; bad=1; continue; }
      grep -q '^[^-]' "$work/walk" || continue
      # The boundary commits stand for everything excluded, in few enough words
      # to fit a command line.
      set -- "$tip"
      for edge in $(sed -n 's/^-//p' "$work/walk"); do set -- "$@" "^$edge"; done
      scan_commits "$@" || bad=1
      scan_binary_commits "$@" || bad=1
      scan_messages "$@" || bad=1
    done <"$work/refs"
    [ "$bad" = 0 ] || exit 1
    ;;
  range)
    if [ -z "${2:-}" ] || [ -z "${3:-}" ]; then echo "usage: scan.sh range BASE HEAD" >&2; exit 2; fi
    base=$(git rev-parse -q --verify "$2^{commit}") || { echo "secret-scan: unknown base $2; blocking." >&2; exit 1; }
    head=$(git rev-parse -q --verify "$3^{commit}") || { echo "secret-scan: unknown head $3; blocking." >&2; exit 1; }
    config_is_committed || exit 1
    bad=0
    scan_commits "$base..$head" || bad=1
    scan_binary_commits "$base..$head" || bad=1
    scan_messages "$base..$head" || bad=1
    [ "$bad" = 0 ] || exit 1
    ;;
  tree)
    # Tracked files only, exactly as committed at HEAD. Checked out through a
    # throwaway index: `git archive` would leave out export-ignore files. The
    # [extend] path in .gitleaks.toml is relative to the cwd, so scan_dir runs
    # from a copy that has it.
    snap="$work/tree"
    mkdir -p "$snap"
    GIT_INDEX_FILE="$work/index" git read-tree HEAD || exit 2
    GIT_INDEX_FILE="$work/index" GIT_ATTR_SOURCE=$attr git -c core.autocrlf=false checkout-index -a --prefix="$snap/" || exit 2
    GIT_ATTR_SOURCE=$attr git -c core.quotepath=off diff --numstat --no-renames "$attr" HEAD >"$work/numstat" || exit 2
    pick_files || exit 2
    while IFS='	' read -r c kind p; do add_blob HEAD "$p" "$snap" "$kind" || exit 1; done <"$work/binary"
    found=0
    for d in "$snap" "$snap".apart*; do
      [ -d "$d" ] || continue
      scan_dir "$d" || found=1
    done
    [ "$found" = 0 ] || exit 1
    ;;
  *)
    echo "usage: scan.sh staged | message FILE | push [REMOTE] | range BASE HEAD | tree" >&2
    exit 2
    ;;
esac
exit 0
