function agy-drain-restart --description "Wait for running agy panes to become idle, exit them cleanly, and relaunch with their resume command"
    node "$HOME/.gemini/config/plugins/pi-intercom/src/drain-restart.mjs" $argv
end
