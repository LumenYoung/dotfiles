function pi-drain-reload --description "Wait for running Pi panes in Herdr to become idle with an empty prompt and run /reload (or --restart-pi)"
    node "$HOME/.gemini/config/plugins/pi-intercom/src/drain-restart.mjs" --pi $argv
end
