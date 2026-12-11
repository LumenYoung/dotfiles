# Semi-autofill agent resume commands in recovered Herdr panes after a reboot.
# Agents (`agy`, `pi`) record their active resume command per `$HC_TERMINAL_ID`
# under `$XDG_STATE_HOME/herdr-resume/panes/<terminalId>.json`.
#
# Behavior:
# - After a reboot (different `/proc/sys/kernel/random/boot_id`), pre-fills the
#   pane's editable fish prompt via `commandline -r` without executing it.
# - After a normal exit back to fish during the same boot (recorded PID gone),
#   clears the file so future reboots won't resurrect intentionally closed agents.
# - While the recorded agent PID is still alive (nested subshell), does nothing.

status is-interactive; or return
set -q HC_TERMINAL_ID; or return
string match -rq '^[A-Za-z0-9_.-]+$' -- "$HC_TERMINAL_ID"; or return

function __herdr_resume_state_file
    set -l state_home "$XDG_STATE_HOME"
    if test -z "$state_home"
        set state_home "$HOME/.local/state"
    end
    printf '%s/herdr-resume/panes/%s.json' "$state_home" "$HC_TERMINAL_ID"
end

function __herdr_resume_read_record --argument-names file
    if command -q jq
        jq -r '[.bootId // "", (.pid // "" | tostring), .agent // "", .alias // "", .command // ""] | join("\u001f")' "$file" 2>/dev/null
        return $status
    end
    if command -q python3
        python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); print("\x1f".join([str(d.get("bootId") or ""), str(d.get("pid") or ""), str(d.get("agent") or ""), str(d.get("alias") or ""), str(d.get("command") or "")]))' "$file" 2>/dev/null
        return $status
    end
    return 1
end

function __herdr_resume_on_prompt --on-event fish_prompt
    set -l state_file (__herdr_resume_state_file)
    test -f "$state_file"; or return

    set -l raw (__herdr_resume_read_record "$state_file")
    if test $status -ne 0 -o -z "$raw"
        return
    end

    set -l parts (string split \x1f -- "$raw")
    set -l saved_boot "$parts[1]"
    set -l saved_pid "$parts[2]"
    set -l agent "$parts[3]"
    set -l alias_name "$parts[4]"
    set -l cmd "$parts[5]"

    if test -z "$cmd"
        rm -f "$state_file"
        return
    end

    set -l current_boot ""
    if test -r /proc/sys/kernel/random/boot_id
        set current_boot (string trim -- (cat /proc/sys/kernel/random/boot_id 2>/dev/null))
    end

    # Same boot: either agent is still running (nested shell -> ignore), or it
    # exited back to this shell cleanly (-> drop stale resume record).
    if test -n "$current_boot" -a "$saved_boot" = "$current_boot"
        if string match -rq '^[0-9]+$' -- "$saved_pid"; and kill -0 "$saved_pid" 2>/dev/null
            return
        end
        rm -f "$state_file"
        return
    end

    # Different boot (recovered pane after reboot): pre-fill once without running.
    if set -q __herdr_resume_applied
        return
    end
    if test -n (string trim -- (commandline))
        return
    end

    set -g __herdr_resume_applied 1
    rm -f "$state_file"

    set -l label "$agent"
    if test -n "$alias_name"
        set label "$label · $alias_name"
    end
    echo -s (set_color cyan) "[herdr-resume]" (set_color normal) " $label — Enter to resume, Ctrl+C to skip"
    commandline -r -- "$cmd"
end
