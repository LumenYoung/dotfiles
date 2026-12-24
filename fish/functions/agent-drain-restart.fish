function agent-drain-restart --description "Drain-restart all running agy and Pi panes in Herdr (full exit and relaunch for both)"
    node "$HOME/.gemini/config/plugins/pi-intercom/src/drain-restart.mjs" --all --restart-pi $argv
end
