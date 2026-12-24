function agent-drain-reload --description "Drain-restart running agy panes and drain-/reload running Pi panes in Herdr"
    node "$HOME/.gemini/config/plugins/pi-intercom/src/drain-restart.mjs" --all $argv
end
