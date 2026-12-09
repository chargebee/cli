# bash completion for chargebee (bash 3.2+; no bash-completion package needed).
# Written for the Chargebee CLI; the request protocol is cobra's (`complete --`,
# `value<TAB>description` lines, then `:<directive>`).
#
# - words come from COMP_LINE (whitespace split), so `key=value` stays one word;
# - registered with `-o nospace`, and a space is added back for a single
#   final candidate unless the CLI asked for NoSpace or the word opens a quote;
# - bash replaces only the text after the last `=`/`:` (COMP_WORDBREAKS), so
#   that part of the word is trimmed from candidates, including after an
#   `--option=` prefix;
# - the words are passed as arguments, never eval'ed.
__chargebee_complete() {
    local line="${COMP_LINE:0:COMP_POINT}"
    local -a words
    read -r -a words <<< "$line"
    local cur=""
    if [[ "$line" != *[[:space:]] && ${#words[@]} -gt 0 ]]; then
        cur="${words[${#words[@]}-1]}"
        unset 'words[${#words[@]}-1]'
    fi
    local out
    out=$(chargebee complete -- "${words[@]:1}" "$cur" 2>/dev/null) || return 0
    local directive="${out##*:}"
    out="${out%:*}"
    [[ "$directive" =~ ^[0-9]+$ ]] || return 0
    (( directive & 1 )) && return 0

    # For --option=value the CLI answers for the value alone. Bash replaces
    # only the text after the last = or : when COMP_WORDBREAKS has =, so the
    # part of the value before that is trimmed from each answer ("keep");
    # otherwise bash replaces the whole word and "--option=" goes back in front.
    local opt="" base="$cur" keep="" lead=""
    case "$cur" in -*=*) opt="${cur%%=*}="; base="${cur#*=}" ;; esac
    if [[ "$COMP_WORDBREAKS" == *=* ]]; then
        case "$base" in *[=:]*) keep="${base%"${base##*[=:]}"}" ;; esac
    else
        lead="$opt"
    fi

    if (( directive & 16 )); then
        local d
        COMPREPLY=()
        while IFS= read -r d; do COMPREPLY+=("$lead${d#"$keep"}/"); done < <(compgen -d -- "$base")
        return 0
    fi

    local value candidate tab=$'\t'
    COMPREPLY=()
    while IFS= read -r candidate; do
        [[ -z "$candidate" ]] && continue
        value="${candidate%%"$tab"*}"
        [[ -n "$keep" && "$value" == "$keep"* ]] && value="${value#"$keep"}"
        COMPREPLY+=("$lead$value")
    done <<< "$out"
    # Inside an open quote ('billing_address[x]=o) bash puts the space inside
    # the quotes it closes, so the value would end with a space: add none there.
    if (( ${#COMPREPLY[@]} == 1 )) && ! (( directive & 2 )) && [[ "$cur" != [\'\"]* ]]; then
        COMPREPLY[0]="${COMPREPLY[0]} "
    fi
    return 0
}
complete -o nospace -F __chargebee_complete chargebee
