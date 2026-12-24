function pi-drain-restart --description "Wait for running Pi panes in Herdr to become idle with an empty prompt, exit cleanly (SIGTERM), and relaunch with pi --session"
    node "$HOME/.gemini/config/plugins/pi-intercom/src/drain-restart.mjs" --pi --restart-pi $argv
end
