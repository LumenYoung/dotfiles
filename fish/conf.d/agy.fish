# Both interactive agy and Pi's agy subprocess should use the same launcher.
if test -x "$HOME/.local/bin/agy"
    fish_add_path --path --prepend "$__fish_config_dir/agy-bin"
end
