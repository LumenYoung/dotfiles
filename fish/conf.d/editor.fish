# Default editor for CLI tools that consult $EDITOR/$VISUAL
# (git, crontab, visudo, systemctl edit, zellij, fzf, ...).
# zsh already exports these from ~/.zshenv; fish inherited nothing, so
# fish sessions had EDITOR empty and CLI tools fell back to `vi` (not installed).
set -gx EDITOR nvim
set -gx VISUAL nvim
