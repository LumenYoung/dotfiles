-- mini.icons has to actually run its `setup()`.
--
-- AstroNvim declares the standalone `nvim-mini/mini.icons` plugin with
-- `lazy = true` + `opts`, which relies on lazy.nvim's module loader firing the
-- plugin when `require("mini.icons")` happens. That never happens here:
-- `lua/plugins/debugprint.lua` pulls in the whole `echasnovski/mini.nvim`
-- suite (loaded eagerly), and that suite ships its own `lua/mini/icons.lua`,
-- so `require("mini.icons")` resolves to mini.nvim's copy and the standalone
-- plugin stays unloaded.
--
-- Without `setup()` no `MiniIcons*` highlight group is created and no
-- `ColorScheme` autocmd re-creates them, so they only exist when the active
-- colorscheme happens to define them (astrotheme does, neofusion/gruvbox
-- material don't). astroui's statusline resolves buffer icons through the
-- `nvim-web-devicons` mock, which calls `nvim_get_hl_by_name("MiniIconsGrey")`
-- and dies with `Invalid highlight name: 'MiniIconsGrey'` as soon as the
-- colorscheme lacks the group.
--
-- Loading the plugin at startup makes lazy.nvim call `setup()` with the
-- AstroNvim-provided `opts` (including the `style = "ascii"` fallback when
-- `icons_enabled = false`).
return {
  "nvim-mini/mini.icons",
  lazy = false,
}